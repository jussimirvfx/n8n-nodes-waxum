import type { IExecuteFunctions, INodeProperties, INodeTypeDescription, ISupplyDataFunctions, SupplyData } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { fail, object, sessionPath } from './transport';

const packages = ['n8n-nodes-waxum', '@agenciavfx/n8n-nodes-waxum'];
export const primaryWaxumTypes = packages.map(name => name + '.waxum');
const fallbackWaxumTypes = packages.map(name => name + '.waxumFallback');
export const fallbackConnectionType = NodeConnectionTypes.AiTool;
export const fallbackResource = 'fallback:session';
export const unconfiguredResource = 'setup';

export const fallbackOutput = {type:fallbackConnectionType, displayName:'Fallback', maxConnections:1,
  filter:{nodes:primaryWaxumTypes}};

export function fallbackOutputs(): INodeTypeDescription['outputs'] {
  const main = JSON.stringify([NodeConnectionTypes.Main]);
  const reserve = JSON.stringify([fallbackOutput], null, 2);
  const unconfigured = JSON.stringify([NodeConnectionTypes.Main, fallbackOutput], null, 2);
  // The n8n picker initially adds the node without an action when opened from the lower port.
  return `={{ $parameter.resource === ${JSON.stringify(fallbackResource)} ? ${reserve}
    : $parameter.resource === ${JSON.stringify(unconfiguredResource)} ? ${unconfigured} : ${main} }}`;
}

export function fallbackInputs(operations: string[], version: 8 | 9): INodeTypeDescription['inputs'] {
  const main = [NodeConnectionTypes.Main];
  const enabled = [...main, {type:fallbackConnectionType, displayName:'Fallback',
    maxConnections:1, required:true, filter:{nodes:version === 8 ? [...primaryWaxumTypes, ...fallbackWaxumTypes] : primaryWaxumTypes}}];
  const reserve = version === 9 ? '$parameter.resource === ' + JSON.stringify(fallbackResource) + ' ? [] : ' : '';
  return `={{ ${reserve}$parameter.enableFallback === true && ${JSON.stringify(operations)}.includes($parameter.operation)
    ? ${JSON.stringify(enabled, null, 2)} : ${JSON.stringify(main)} }}`;
}

export function fallbackSwitch(operations: string[], version: 8 | 9): INodeProperties[] {
  return [
    {displayName:'Enable Fallback Session', name:'enableFallback', type:'boolean', default:false,
      noDataExpression:true, displayOptions:{show:{operation:operations}}},
    {displayName:version === 8 ? 'Connect a Waxum node below this node on the canvas.'
      : 'Connect Waxum below this node and choose Fallback Session in Category.',
      name:'fallbackSocketNotice', type:'notice', default:'', displayOptions:{show:{operation:operations,enableFallback:[true]}}},
  ];
}

export function supplyFallbackSession(context: ISupplyDataFunctions, itemIndex: number): SupplyData {
  const value = context.getNodeParameter('sessionId', itemIndex, '');
  const sessionId = (typeof value === 'string' ? value : String(object(value).value ?? '')).trim();
  sessionPath(sessionId);
  return {response:{kind:'waxum-fallback-session',sessionId,
    credentialId:context.getNode().credentials?.waxumApi?.id,
    expectedSenderPhone:context.getNodeParameter('expectedSenderPhone', itemIndex, '')}};
}

/** The sub-node supplies a reserve number. The main node still owns the only send request. */
export function linkedFallback(context: IExecuteFunctions, itemIndex: number) {
  if (context.getNode().typeVersion < 8 || context.getNodeParameter('enableFallback', itemIndex, false) !== true) return undefined;
  return async () => {
    const selected = object(await context.getInputConnectionData(fallbackConnectionType, itemIndex));
    if (selected.kind !== 'waxum-fallback-session' || typeof selected.sessionId !== 'string') {
      return fail('FALLBACK_NOT_CONNECTED', 'Connect a Waxum node configured as Fallback Session to the Fallback port.');
    }
    const credentialId = context.getNode().credentials?.waxumApi?.id;
    if (!credentialId || selected.credentialId !== credentialId) {
      return fail('FALLBACK_CREDENTIAL_MISMATCH', 'Select the same Waxum credential in the main and fallback nodes.');
    }
    sessionPath(selected.sessionId);
    return {sessions:[{sessionId:selected.sessionId,expectedSenderPhone:selected.expectedSenderPhone}]};
  };
}
