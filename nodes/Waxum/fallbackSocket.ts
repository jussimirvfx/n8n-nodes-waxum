import type { IDataObject, IExecuteFunctions, INodeProperties, INodeTypeDescription, ISupplyDataFunctions, SupplyData } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { fail, object, sessionPath } from './transport';

const packages = ['n8n-nodes-waxum', '@agenciavfx/n8n-nodes-waxum'];
export const primaryWaxumTypes = packages.map(name => name + '.waxum');
const fallbackWaxumTypes = packages.map(name => name + '.waxumFallback');
export const fallbackConnectionType = NodeConnectionTypes.AiTool;
export const fallbackResource = 'fallback:session';
export const fallbackPriorityParameter = 'fallbackPriority';
export const fallbackPortName = 'Fallback Error';
const defaultFallbackPriority = 1;

export const fallbackOutput = {type:fallbackConnectionType, displayName:'Fallback', maxConnections:1,
  filter:{nodes:primaryWaxumTypes}};

export function fallbackOutputs(): INodeTypeDescription['outputs'] {
  const main = JSON.stringify([NodeConnectionTypes.Main]);
  const reserve = JSON.stringify([{...fallbackOutput, displayName:fallbackPortName}], null, 2);
  // The lower connector's picker adds an unconfigured Waxum, while ordinary actions set a category.
  return `={{ (!$parameter.resource || $parameter.resource === ${JSON.stringify(fallbackResource)})
    ? ${reserve} : ${main} }}`;
}

export function fallbackInputs(operations: string[], version: 8 | 9): INodeTypeDescription['inputs'] {
  const main = [NodeConnectionTypes.Main];
  const enabled = [...main, {
    type:fallbackConnectionType,
    displayName:version === 8 ? 'Fallback' : fallbackPortName,
    ...(version === 8 ? {maxConnections:1} : {}),
    required:true,
    filter:{nodes:version === 8 ? [...primaryWaxumTypes, ...fallbackWaxumTypes] : primaryWaxumTypes},
  }];
  const reserve = version === 9 ? '$parameter.resource === ' + JSON.stringify(fallbackResource) + ' ? [] : ' : '';
  return `={{ ${reserve}$parameter.enableFallback === true && ${JSON.stringify(operations)}.includes($parameter.operation)
    ? ${JSON.stringify(enabled, null, 2)} : ${JSON.stringify(main)} }}`;
}

export function fallbackSwitch(operations: string[], version: 8 | 9): INodeProperties[] {
  return [
    {displayName:'Enable Fallback Session', name:'enableFallback', type:'boolean', default:false,
      noDataExpression:true, displayOptions:{show:{operation:operations}}},
    {displayName:version === 8 ? 'Connect a Waxum node below this node on the canvas.'
      : 'Add one or more Waxum reserve sessions with + on the Fallback Error connector.',
      name:'fallbackSocketNotice', type:'notice', default:'', displayOptions:{show:{operation:operations,enableFallback:[true]}}},
  ];
}

export const fallbackPriorityProperty: INodeProperties = {
  displayName: 'Priority',
  name: fallbackPriorityParameter,
  type: 'number',
  default: defaultFallbackPriority,
  typeOptions: {minValue: 1, numberPrecision: 0},
  noDataExpression: true,
  description: 'Lower numbers are tried first. With the same priority, the leftmost reserve is tried first.',
  displayOptions: {show: {resource: [fallbackResource]}},
};

function reservePriority(value: unknown): number {
  if (value === undefined) return defaultFallbackPriority;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return fail('INVALID_FALLBACK_PRIORITY', 'Enter a positive whole number for fallback priority.');
  }
  return value;
}

export function supplyFallbackSession(context: ISupplyDataFunctions, itemIndex: number): SupplyData {
  const value = context.getNodeParameter('sessionId', itemIndex, '');
  const sessionId = (typeof value === 'string' ? value : String(object(value).value ?? '')).trim();
  sessionPath(sessionId);
  const node = context.getNode();
  const priority = node.typeVersion >= 9
    ? reservePriority(context.getNodeParameter(fallbackPriorityParameter, itemIndex, defaultFallbackPriority))
    : defaultFallbackPriority;
  const recordSent = (receipt: IDataObject) => {
    const {index} = context.addInputData(fallbackConnectionType, [[{json:{sessionId}}]]);
    context.addOutputData(fallbackConnectionType, index, [[{json:receipt}]]);
  };
  return {response:{kind:'waxum-fallback-session',sessionId,priority,
    credentialId:node.credentials?.waxumApi?.id,
    expectedSenderPhone:context.getNodeParameter('expectedSenderPhone', itemIndex, ''),
    nodeName:node.name, left:node.position?.[0], recordSent}};

}

/** The sub-node supplies a reserve number. The main node still owns the only send request. */
export function linkedFallback(context: IExecuteFunctions, itemIndex: number) {
  if (context.getNode().typeVersion < 8 || context.getNodeParameter('enableFallback', itemIndex, false) !== true) return undefined;
  return async () => {
    const data = await context.getInputConnectionData(fallbackConnectionType, itemIndex);
    const reserves = Array.isArray(data) ? data : data == null ? [] : [data];
    if (reserves.length === 0) {
      return fail('FALLBACK_NOT_CONNECTED', 'Connect a Waxum reserve session to the fallback port.');
    }
    const credentialId = context.getNode().credentials?.waxumApi?.id;
    const sessions = reserves.map(reserve => {
      const selected = object(reserve);
      if (selected.kind !== 'waxum-fallback-session' || typeof selected.sessionId !== 'string') {
        return fail('FALLBACK_NOT_CONNECTED', 'Connect a Waxum reserve session to the fallback port.');
      }
      if (!credentialId || selected.credentialId !== credentialId) {
        return fail('FALLBACK_CREDENTIAL_MISMATCH', 'Select the same Waxum credential in the main and fallback nodes.');
      }
      sessionPath(selected.sessionId);
      const priority = reservePriority(selected.priority);
      const left = typeof selected.left === 'number' && Number.isFinite(selected.left)
        ? selected.left : Number.MAX_SAFE_INTEGER;
      const trace = typeof selected.nodeName === 'string' && typeof selected.recordSent === 'function'
        ? {nodeName:selected.nodeName, priority, recordSent:selected.recordSent} : undefined;
      return {sessionId:selected.sessionId, expectedSenderPhone:selected.expectedSenderPhone, priority, left, trace};
    });
    sessions.sort((a, b) => a.priority - b.priority || a.left - b.left);
    return {sessions};
  };
}
