import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeProperties, INodePropertyOptions, ISupplyDataFunctions, SupplyData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { WaxumV4 } from './WaxumV4';
import { fallbackSessionsProperty } from './sessionOptions';
import { fallbackInputs, fallbackOutputs, fallbackPortName, fallbackPriorityParameter, fallbackPriorityProperty, fallbackResource, fallbackSwitch, linkedFallback,
  supplyFallbackSession } from './fallbackSocket';
import { actions, categories } from './catalog.generated';
import type { ApiChannel, CatalogAction, CatalogField } from './catalog-types';
import { MAX_BINARY_BYTES, OPERATIONS, SEND_OPERATIONS, destination, jsonField, replyButtonItems, required } from './actions';
import { apiBase, canChangeSender, confirmSend, fail, httpStatus, loggedIn, object, reportConfirmedSender, resolveTarget, selectSender, sessionPath, verifySenderPhone, WaxumError, type SenderSelection } from './transport';

const channels = [
  {name: 'WhatsApp Web (Unofficial)', value: 'web'},
  {name: 'WhatsApp Cloud API (Official)', value: 'cloud'},
] as const;
const validatedCategory = 'validated';
const validatedOptions = OPERATIONS.map(([value, name]) => ({value, name, action: name}));
const byId = new Map(actions.map(action => [action.id, action]));
const globalActions = actions.filter(action => !action.path.includes('{sid}')).map(action => action.id);
const isAvailable = (action: CatalogAction, channel: ApiChannel) => !action.channel || action.channel === channel;
const webSendEndpoints = new Set([
  'text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'poll',
  'buttons', 'list', 'cta-url', 'quick-reply', 'contact', 'interactive',
].map(operation => '/sessions/{sid}/messages/' + operation));
const supportsDelivery = (action: CatalogAction) => action.method === 'POST' && webSendEndpoints.has(action.path);
export function isCatalogSend(operation: string): boolean {
  const action = byId.get(operation);
  return Boolean(action && supportsDelivery(action));
}
const fallbackOperations = [...SEND_OPERATIONS, ...actions.filter(supportsDelivery).map(action => action.id)];
const argName = (field: CatalogField) => 'arg_' + field.name;
const resourceId = (channel: ApiChannel, group: string) => channel + ':' + group;

function operationFields(action: CatalogAction): INodeProperties[] {
  return action.fields.map(field => {
    const type = {text: 'string', textarea: 'string', file: 'string', checkbox: 'boolean',
      number: 'number', json: 'json', select: 'options'}[field.type] as INodeProperties['type'];
    const defaultValue = field.default ?? (field.type === 'checkbox' ? false
      : field.type === 'select' ? field.options?.[0] ?? '' : field.type === 'file' ? 'data' : '');
    const isOptionalSendSetting = action.group === 'send' && !field.required && !field.in_path &&
      (field.name === 'link_preview' || field.name === 'send_at');
    return {
      name: argName(field), displayName: field.label || field.name, type: isOptionalSendSetting ? 'hidden' : type,
      default: defaultValue, required: field.required || field.in_path,
      displayOptions: {show: {operation: [action.id]}},
      placeholder: field.placeholder,
      ...(field.type === 'select' ? {options: field.options?.map(option => ({name: option, value: option}))} : {}),
      ...(field.type === 'textarea' ? {typeOptions: {rows: 4}} : {}),
      ...(field.type === 'file' ? {description: 'Name of the input binary field containing the file'} : {}),
      ...(/(?:^|_)(?:token|secret|password|pin|media_key)(?:$|_)/i.test(field.name)
        ? {typeOptions: {password: true}} : {}),
    };
  });
}

function catalogProperties(legacy: INodeProperties[], version: 5 | 6 | 7 | 8 | 9): INodeProperties[] {
  const resources: INodePropertyOptions[] = [];
  const nativeResources = version >= 6;
  const properties: INodeProperties[] = [nativeResources
    ? {displayName: 'Category', name: 'resource', type: 'options',
        default: version === 9 ? fallbackResource : 'web:info', noDataExpression: true, options: resources}
    : {displayName: 'Channel', name: 'apiChannel', type: 'hidden', default: 'web',
        noDataExpression: true, options: [...channels]}];
  for (const {value: channel} of channels) {
    const available = actions.filter(action => isAvailable(action, channel));
    const groups = new Map<string, INodePropertyOptions[]>();
    for (const action of available) {
      const options = groups.get(action.group) ?? [];
      options.push({name: action.label, value: action.id, action: action.label});
      groups.set(action.group, options);
    }
    if (channel === 'web') groups.set(validatedCategory, validatedOptions);
    const optionsByGroup = Array.from(groups, ([group, options]) => ({
      name: (categories[group] ?? 'Validated Actions') +
        ' (' + options.length + ')', value: group,
    }));
    if (!nativeResources) properties.push({
      displayName: 'Category', name: 'category', type: 'hidden', noDataExpression: true,
      default: 'info', displayOptions: {show: {apiChannel: [channel]}},
      options: optionsByGroup,
    });
    for (const option of optionsByGroup) {
      const group = option.value;
      const options = groups.get(group)!;
      if (nativeResources) {
        const channelLabel = channel === 'web' ? 'Web' : 'Cloud API';
        resources.push({name: channelLabel + ' · ' + (categories[group] ?? 'Validated Actions'),
          value: resourceId(channel, group)});
      }
      properties.push({
        displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true,
        default: String(options[0].value), options,
        displayOptions: {show: nativeResources ? {resource: [resourceId(channel, group)]}
          : {apiChannel: [channel], category: [group]}},
      });
    }
  }
  if (version === 9) {
    resources.push({name:fallbackPortName,value:fallbackResource});
    properties.push(fallbackPriorityProperty);
    // Honor any sender check saved by the previous release without showing it on new reserves.
    properties.push({
      displayName:'Expected Sender Phone Number', name:'expectedSenderPhone', type:'hidden', default:'',
      displayOptions:{show:{resource:[fallbackResource]}},
    });
  }
  const legacyVisibility = nativeResources
    ? {resource: ['web:validated']} : {apiChannel: ['web'], category: [validatedCategory]};
  for (const property of legacy) {
    if (property.name === 'sessionId') {
      properties.push({...property,
        ...(nativeResources ? {typeOptions: {...property.typeOptions, loadOptionsDependsOn: ['resource']}} : {}),
        displayOptions: {hide: {operation: globalActions}},
      });
      continue;
    }
    if (property.name !== 'operation' && (version < 7 || property.name !== 'fallbackSessions')) {
      properties.push({...property, displayOptions: {...property.displayOptions,
        show: {...property.displayOptions?.show, ...legacyVisibility}}});
    }
  }
  properties.push(...actions.flatMap(operationFields));
  if (version < 7) properties.push(fallbackSessionsProperty({show: {operation: actions.filter(supportsDelivery).map(action => action.id),
    ...(nativeResources ? {resource: ['web:send', 'cloud:send']} : {category: ['send']})}}));
  properties.push({displayName: 'Confirm Sensitive Operation', name: 'confirmAction', type: 'boolean',
    default: false, noDataExpression: true,
    description: 'Whether to allow this operation, which can delete data, change access, or interrupt sessions',
    displayOptions: {show: {operation: actions.filter(action => action.confirm).map(action => action.id)}}});
  if (version === 8 || version === 9) properties.push(...fallbackSwitch(fallbackOperations, version));
  return properties;
}

async function requestParts(context: IExecuteFunctions, index: number, action: CatalogAction, sessionId: string, channel: ApiChannel) {
  const query = new URLSearchParams();
  const body: Record<string, unknown> = {};
  const files: Array<{name: string; file: Blob; fileName: string}> = [];
  let path = action.path.includes('{sid}') ? action.path.replace('{sid}', sessionPath(sessionId).slice('/sessions/'.length)) : action.path;
  const replyButtons = action.id === 'send/buttons';
  const quickReply = action.id === 'send/quick-reply' || (replyButtons && channel === 'web');
  // The Web transport adds interactive message metadata for native quick replies.
  if (replyButtons && quickReply) path = path.replace(/\/buttons$/, '/quick-reply');
  for (const field of action.fields) {
    const value = context.getNodeParameter(argName(field), index, field.type === 'checkbox' ? false : '');
    if (value === undefined || value === null || value === '') {
      if (field.required || field.in_path) fail('INVALID_FIELD', 'Enter ' + (field.label || field.name) + '.');
      continue;
    }
    if (field.type === 'file') {
      const property = required(value, 'Input Binary Field', 100);
      const metadata = context.helpers.assertBinaryData(index, property);
      const buffer = await context.helpers.getBinaryDataBuffer(index, property);
      if (!buffer.length || buffer.length > MAX_BINARY_BYTES) fail('MEDIA_SIZE_LIMIT', 'Provide a non-empty file up to 16 MiB.');
      files.push({name: field.name, file: new Blob([new Uint8Array(buffer)], {
        type: metadata.mimeType || 'application/octet-stream',
      }), fileName: metadata.fileName || 'file'});
      continue;
    }
    const parsed = field.type === 'json' ? jsonField(value, field.label || field.name) : value;
    if (field.in_path) {
      const segment = String(parsed);
      if (!segment.trim() || segment === '.' || segment === '..') fail('INVALID_FIELD', 'Invalid ID: ' + field.name + '.');
      path = path.replace('{' + field.name + '}', encodeURIComponent(segment));
    } else if (field.in_query || action.method === 'GET') query.set(field.name,
      parsed !== null && typeof parsed === 'object' ? JSON.stringify(parsed) : String(parsed));
    else {
      const name = field.name === 'text' && (replyButtons || quickReply)
        ? quickReply ? 'body_text' : 'content_text'
        : quickReply && field.name === 'footer' ? 'footer_text' : field.name;
      body[name] = quickReply && field.name === 'buttons' ? replyButtonItems(parsed) : parsed;
    }
  }
  const params = query.toString();
  if (params) path += '?' + params;
  if (files.length) {
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) form.append(key,
      typeof value === 'object' ? JSON.stringify(value) : String(value));
    for (const {name, file, fileName} of files) form.append(name, file, fileName);
    return {path, body: form};
  }
  const content = action.rawBody ? body[action.rawBody] : Object.keys(body).length ? body : undefined;
  return {path, body: content as IDataObject | undefined};
}

export class WaxumV5 extends WaxumV4 {
  constructor(version: 5 | 6 | 7 | 8 | 9 = 5) {
    super();
    this.description = {...this.description, version,
      ...(version === 8 || version === 9 ? {inputs: fallbackInputs(fallbackOperations, version)} : {}),
      ...(version === 9 ? {
        outputs: fallbackOutputs(),
        subtitle: `={{ $parameter.resource === '${fallbackResource}'
          ? '${fallbackPortName} · ' + ($parameter.${fallbackPriorityParameter} || 1)
          : $parameter.operation }}`,
      } : {}),
      properties: catalogProperties(this.description.properties, version)};
  }

  async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
    if (this.getNode().typeVersion < 9 || this.getNodeParameter('resource', itemIndex, fallbackResource) !== fallbackResource) {
      throw new NodeOperationError(this.getNode(), 'Choose Fallback Error in Category to use this Waxum node as a reserve.');
    }
    return supplyFallbackSession(this, itemIndex);
  }

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    if (!this.getInputData().length) return [[]];
    const typeVersion = this.getNode().typeVersion;
    if (typeVersion >= 9) {
      const resource = this.getNodeParameter('resource', 0, fallbackResource);
      if (resource === fallbackResource) throw new NodeOperationError(this.getNode(), 'This Waxum node supplies the reserve session to the connected sender.');
    }
    const operation = String(this.getNodeParameter('operation', 0));
    const [channel, category] = typeVersion >= 6
      ? String(this.getNodeParameter('resource', 0)).split(':')
      : [this.getNodeParameter('apiChannel', 0, 'web'), this.getNodeParameter('category', 0)];
    if (channel === 'web' && category === validatedCategory && validatedOptions.some(option => option.value === operation)) {
      return WaxumV4.prototype.execute.call(this);
    }
    if (this.getNode().retryOnFail) throw new NodeOperationError(this.getNode(),
      'Turn off Retry On Fail to avoid duplicate actions.');
    const action = byId.get(operation);
    if (!action || (channel !== 'web' && channel !== 'cloud') || !isAvailable(action, channel) || action.group !== category) {
      throw new NodeOperationError(this.getNode(), 'Select an operation available for the chosen resource and channel.');
    }
    const results: INodeExecutionData[] = [];
    for (let index = 0; index < this.getInputData().length; index++) {
      try {
        if (action.confirm && this.getNodeParameter('confirmAction', index, false) !== true) {
          fail('CONFIRM_ACTION', 'Enable Confirm Sensitive Operation to run this operation.');
        }
        const selected = this.getNodeParameter('sessionId', index, '');
        const primaryId = typeof selected === 'string' ? selected : String(object(selected).value ?? '');
        const parts = await requestParts(this, index, action, primaryId, channel);
        const sendsMessage = supportsDelivery(action);
        const sendOnWeb = channel === 'web' && sendsMessage;
        const visualFallback = typeVersion === 7 && sendsMessage && this.getNode().onError === 'continueErrorOutput';
        const sendField = (key: string) => parts.body instanceof FormData ? parts.body.get(key) : object(parts.body)[key];
        let expectedChat = sendOnWeb ? destination(required(sendField('to'), 'Recipient')).to : '';
        const target = String(sendField('to') ?? '').trim();
        const attachedMediaId = channel === 'cloud' && ['image', 'video', 'audio', 'document', 'sticker']
          .some(key => object(sendField(key)).id);
        const eligibleFallback = sendsMessage && canChangeSender(target, sendField('reply_to'), sendField('send_at')) && !attachedMediaId;
        const fallback = eligibleFallback
          ? typeVersion < 7 ? this.getNodeParameter('fallbackSessions', index, {}) : linkedFallback(this, index)
          : undefined;
        const credentials = await this.getCredentials('waxumApi');
        const base = apiBase(String(credentials.baseUrl));
        const request = this.helpers.httpRequestWithAuthentication.bind(this);
        let path = '';
        let sender: {sessionId?: string; fallbackFromSessionId?: string} = {};
        let selectedSender: SenderSelection | undefined;
        if (action.path.includes('{sid}')) {
          const primaryPath = sessionPath(primaryId);
          const expectedProvider = channel === 'cloud' ? 'whatsapp_cloud' : 'whatsapp_web';
          const selection = await selectSender(primaryId, undefined, fallback, async (id, phone, hasFallback) => {
            const read = async () => {
              const session = object(await request('waxumApi', {
                method: 'GET', url: base + sessionPath(id), json: true, timeout: 10000, disableFollowRedirect: true,
              }));
              if (session.id !== id || session.provider !== expectedProvider) {
                fail('CHANNEL_MISMATCH', 'The selected session belongs to another channel.');
              }
              return session;
            };
            const session = await read();
            if ((hasFallback || visualFallback) && !loggedIn(session)) fail('SESSION_DISCONNECTED', 'The session is disconnected. Connect WhatsApp before sending.');
            verifySenderPhone(session, phone);
            return session;
          });
          path = sessionPath(selection.sessionId);
          if (sendsMessage) {
            selectedSender = selection;
            const {sessionId, fallbackFromSessionId} = selection;
            sender = {sessionId, ...(fallbackFromSessionId ? {fallbackFromSessionId} : {})};
          }
          parts.path = path + parts.path.slice(primaryPath.length);
        }
        const resolveTextRecipient = typeVersion >= 9 && sendOnWeb && operation === 'send/text';
        if (resolveTextRecipient || (parts.path === path + '/messages/quick-reply' && channel === 'web')) {
          const body = object(parts.body);
          const target = destination(required(body.to, 'Recipient'));
          const resolved = await resolveTarget(target, path, (method, lookupPath, data) =>
            request('waxumApi', {method, url: base + lookupPath, body: data as IDataObject,
              json: true, timeout: 10000, disableFollowRedirect: true}));
          body.to = resolved.canonicalTo;
          expectedChat = resolved.canonicalTo;
        }
        const response = await request('waxumApi', {
          method: action.method, url: base + parts.path, ...(parts.body !== undefined ? {body: parts.body} : {}),
          ...(action.download ? {encoding: 'arraybuffer' as const, returnFullResponse: true} : {json: true}),
          timeout: 45000, disableFollowRedirect: true,
        });
        let data = response === undefined || response === '' ? null : response;
        let binary: INodeExecutionData['binary'];
        if (action.download) {
          const reply = object(response);
          const buffer = Buffer.isBuffer(reply.body) ? reply.body : reply.body instanceof ArrayBuffer ? Buffer.from(reply.body) : null;
          if (!buffer?.length || buffer.length > MAX_BINARY_BYTES) fail('MEDIA_SIZE_LIMIT', 'The returned file must be no larger than 16 MiB.');
          const mimeType = String(object(reply.headers)['content-type'] ?? 'application/octet-stream').split(';')[0];
          const extension = action.id === 'info/export' ? 'zip' : (mimeType.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
          binary = {data: await this.helpers.prepareBinaryData(buffer, 'waxum.' + (extension || 'bin'), mimeType)};
          data = {binaryProperty: 'data', size: buffer.length, mimeType};
        }
        const reply = object(data);
        const buttonAccepted = (operation === 'send/buttons' || operation === 'send/quick-reply') &&
          reply.status === 'sent' && typeof reply.message_id === 'string' && reply.message_id.length > 0;
        const scheduled = sendOnWeb && Boolean(sendField('send_at')) && reply.status === 'pending' &&
          typeof reply.schedule_id === 'string' && Boolean(reply.schedule_id.trim());
        const confirmed = sendOnWeb && !scheduled;
        if (confirmed) {
          await confirmSend(path, expectedChat, reply, (method, url, _body, timeoutMs) =>
            request('waxumApi', {method, url: base + url, json: true, timeout: timeoutMs, disableFollowRedirect: true}));
        }
        const sentBy = confirmed && selectedSender && typeVersion >= 9
          ? reportConfirmedSender(selectedSender, reply.message_id) : undefined;
        results.push({json: {success: true, provider: 'waxum', operation, data,
          ...(sentBy ? {sentBy} : {}),
          ...(buttonAccepted || confirmed ? {accepted: true, deliveryStatus: 'unconfirmed'} : {}),
          ...(confirmed ? {sendStatus: 'sent'} : scheduled ? {sendStatus: 'scheduled', accepted: false} : {}),
          waxum: {...sender, sourceWorkflowId: this.getWorkflow().id, sourceExecutionId: this.getExecutionId(), sourceNodeId: this.getNode().id}},
          pairedItem: {item: index}, ...(binary ? {binary} : {})});
      } catch (error) {
        const code = error instanceof WaxumError ? error.code : 'WAXUM_API_ERROR';
        const status = httpStatus(error);
        const message = error instanceof WaxumError ? error.message :
          status === 401 || status === 403 ? 'The Waxum credential does not have permission for this operation or session.' :
            Number.isInteger(status) && status >= 400 && status <= 599 ? 'Waxum returned HTTP ' + status + '.' :
              'Waxum did not confirm the operation. Check the result before retrying.';
        const detail = new NodeOperationError(this.getNode(), message, {itemIndex: index, description: code});
        if (!this.continueOnFail()) throw detail;
        results.push({json: {success: false, error: message, code,
          ...(error instanceof WaxumError && error.delivery ? {uncertain: error.uncertain, ...error.delivery} : {})}, pairedItem: {item: index},
          ...(this.getNode().onError === 'continueErrorOutput' ? {error: detail} : {})});
      }
    }
    return [results];
  }
}
