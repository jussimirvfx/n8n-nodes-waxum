import type { IExecuteFunctions, INodeProperties, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { fail, object, sessionPath } from './transport';

const packages = ['n8n-nodes-waxum', '@agenciavfx/n8n-nodes-waxum'];
export const primaryWaxumTypes = packages.map(name => name + '.waxum');
const fallbackWaxumTypes = packages.map(name => name + '.waxumFallback');
export const fallbackConnectionType = NodeConnectionTypes.AiTool;

export function fallbackInputs(operations: string[]): INodeTypeDescription['inputs'] {
  const main = [NodeConnectionTypes.Main];
  const enabled = [...main, {type:fallbackConnectionType, displayName:'Fallback',
    maxConnections:1, required:true, filter:{nodes:fallbackWaxumTypes}}];
  return `={{ $parameter.enableFallback === true && ${JSON.stringify(operations)}.includes($parameter.operation)
    ? ${JSON.stringify(enabled, null, 2)} : ${JSON.stringify(main)} }}`;
}

export function fallbackSwitch(operations: string[]): INodeProperties[] {
  return [
    {displayName:'Enable Fallback Session', name:'enableFallback', type:'boolean', default:false,
      noDataExpression:true, displayOptions:{show:{operation:operations}}},
    {displayName:'Connect a Waxum Fallback node below this node on the canvas.',
      name:'fallbackSocketNotice', type:'notice', default:'', displayOptions:{show:{operation:operations,enableFallback:[true]}}},
  ];
}

/** The sub-node supplies a reserve number. The main node still owns the only send request. */
export function linkedFallback(context: IExecuteFunctions, itemIndex: number) {
  if (context.getNode().typeVersion !== 8 || context.getNodeParameter('enableFallback', itemIndex, false) !== true) return undefined;
  return async () => {
    const selected = object(await context.getInputConnectionData(fallbackConnectionType, itemIndex));
    if (selected.kind !== 'waxum-fallback-session' || typeof selected.sessionId !== 'string') {
      return fail('FALLBACK_NOT_CONNECTED', 'Connect a Waxum Fallback node to the Fallback port.');
    }
    const credentialId = context.getNode().credentials?.waxumApi?.id;
    if (!credentialId || selected.credentialId !== credentialId) {
      return fail('FALLBACK_CREDENTIAL_MISMATCH', 'Select the same Waxum credential in the main and fallback nodes.');
    }
    sessionPath(selected.sessionId);
    return {sessions:[{sessionId:selected.sessionId,expectedSenderPhone:selected.expectedSenderPhone}]};
  };
}
