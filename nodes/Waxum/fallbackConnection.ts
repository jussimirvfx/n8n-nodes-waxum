import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IDataObject, IExecuteFunctions, IGetNodeParameterOptions } from 'n8n-workflow';
import { SEND_OPERATIONS } from './actions';
import { apiBase, canChangeSender, fail, object, type Json } from './transport';
import { isCatalogSend, type WaxumV5 } from './WaxumV5';

const globalParameters = new Set(['operation', 'resource', 'category', 'apiChannel']);

type ExecutionOverrides = Partial<Omit<IExecuteFunctions, 'getNodeParameter'>> & {
  getNodeParameter?: (name: string, index?: number, fallback?: unknown, options?: IGetNodeParameterOptions) => unknown;
};

export function withExecutionOverrides(context: IExecuteFunctions, overrides: ExecutionOverrides): IExecuteFunctions {
  return new Proxy(context, {get(target, key) {
    if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}

function canRoute(parameters: Json): boolean {
  const operation = String(parameters.operation ?? '');
  const options = object(parameters.options);
  const to = typeof parameters.to === 'string' && SEND_OPERATIONS.includes(operation) ? parameters.to : parameters.arg_to;
  if (typeof to !== 'string' || !to.trim() || options.validationOnly === true) return false;
  if (!canChangeSender(to.trim().toLowerCase(), options.replyTo || parameters.arg_reply_to, parameters.arg_send_at)) return false;
  if (String(parameters.resource).startsWith('cloud:') &&
      ['image', 'video', 'audio', 'document', 'sticker'].some(key => object(parameters['arg_' + key]).id)) return false;
  return SEND_OPERATIONS.includes(operation) || isCatalogSend(operation);
}

function sign(payload: string, token: string): Buffer {
  return createHmac('sha256', token).update('waxum-fallback/v1\0').update(payload).digest();
}

export function enableFallbackOutput(node: WaxumV5): WaxumV5 {
  const execute = node.execute;
  node.execute = async function(this: IExecuteFunctions) {
    const source = this.getNode();
    if (source.onError !== 'continueErrorOutput') return execute.call(this);
    const common: Json = {};
    const inputs = this.getInputData();
    const parameters = inputs.map((): Json => ({}));
    const context = withExecutionOverrides(this, {getNodeParameter: (name, index = 0, fallback, options) => {
      const value = this.getNodeParameter(name, index, fallback, options);
      if (globalParameters.has(name)) common[name] = value;
      else if (parameters[index]) parameters[index][name] = value;
      return value;
    }});
    const output = await execute.call(context);
    const errors = (output[0] ?? []).filter(item => item.error);
    for (const item of errors) item.json.waxumFallback = null;
    const routable = errors.filter(item => item.json.code === 'SESSION_DISCONNECTED');
    if (!routable.length) return output;
    const credentials = await this.getCredentials('waxumApi');
    const token = typeof credentials.apiToken === 'string' ? credentials.apiToken : '';
    if (!token) return output;
    const base = apiBase(String(credentials.baseUrl));

    for (const item of routable) {
      const index = Array.isArray(item.pairedItem) || typeof item.pairedItem !== 'object' ? undefined : item.pairedItem.item;
      if (index === undefined || !parameters[index]) continue;
      const values = {...common, ...parameters[index]};
      if (!canRoute(values)) continue;
      const primary = values.sessionId;
      const sessionId = typeof primary === 'string' ? primary : object(primary).value;
      if (typeof sessionId !== 'string' || !sessionId) continue;
      const payload = JSON.stringify({nonce:randomUUID(), base, sessionId, source: source.name,
        workflowId:this.getWorkflow().id, executionId:this.getExecutionId(), parameters:values});
      item.json.waxumFallback = {payload, signature: sign(payload, token).toString('hex')};
      if (inputs[index].binary) item.binary = inputs[index].binary;
    }
    return output;
  };
  return node;
}

export function readFallback(context: IExecuteFunctions, data: IDataObject, base: string, token: string) {
  const {payload, signature} = object(data.waxumFallback);
  if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) {
    return fail('FALLBACK_INPUT_REQUIRED', 'Connect the Error output of a Waxum send that failed before sending.');
  }
  if (!token || !timingSafeEqual(sign(payload, token), Buffer.from(signature, 'hex'))) {
    return fail('FALLBACK_CREDENTIAL_MISMATCH', 'Select the same Waxum credential as the primary sender.');
  }
  const envelope = object(JSON.parse(payload));
  const source = context.getInputSourceData();
  const primaryType = context.getNode().type.replace(/\.waxumFallback$/, '.waxum');
  const fromPrimary = context.getParentNodes(context.getNode().name, {depth:1})
    .some(node => node.name === source.previousNode && node.type === primaryType && node.typeVersion === 7);
  if (source.previousNodeOutput !== 1 || !fromPrimary || envelope.source !== source.previousNode ||
      envelope.base !== base || envelope.workflowId !== context.getWorkflow().id ||
      envelope.executionId !== context.getExecutionId() || typeof envelope.sessionId !== 'string') {
    return fail('FALLBACK_SOURCE_MISMATCH', 'Connect this node directly to the primary Waxum Error output in the same execution.');
  }
  const parameters = object(envelope.parameters);
  if (!canRoute(parameters)) return fail('FALLBACK_UNSUPPORTED', 'This operation cannot switch the sender.');
  return {parameters, signature, primarySession: envelope.sessionId};
}
