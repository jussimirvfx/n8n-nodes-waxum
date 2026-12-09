import type { ILoadOptionsFunctions, INodeListSearchResult, INodePropertyMode, INodeProperties } from 'n8n-workflow';
import { apiBase, object } from './transport';
import { languageParameter, portuguese } from './localization';

export const sessionModes: INodePropertyMode[] = [
  {displayName: 'From List', name: 'list', type: 'list',
    typeOptions: {searchListMethod: 'searchSessions', searchable: true}},
  {displayName: 'By ID', name: 'id', type: 'string', placeholder: 'notificacoes-clientes-vfx'},
];

async function listSessions(this: ILoadOptionsFunctions, filter: string, defaultChannel?: 'web'): Promise<INodeListSearchResult> {
  const credentials = await this.getCredentials('waxumApi');
  const url = apiBase(String(credentials.baseUrl)) + '/sessions';
  const response = object(await this.helpers.httpRequestWithAuthentication.call(this, 'waxumApi', {
    method: 'GET', url, json: true, timeout: 10000, disableFollowRedirect: true,
  }));
  const parameters = this.getCurrentNodeParameters?.();
  const isPortuguese = parameters?.[languageParameter] === portuguese;
  if (!Array.isArray(response.sessions)) throw new Error(isPortuguese
    ? 'O Waxum não retornou a lista de sessões.'
    : 'Waxum did not return a session list.');
  const [selectedChannel, category] = typeof parameters?.resource === 'string'
    ? parameters.resource.split(':') : [parameters?.apiChannel, parameters?.category];
  // This picker is only shown for transcription from received media, which uses the Web download endpoint.
  const transcribingReceivedMedia = category === 'transcription' || parameters?.operation === 'transcribeAudio';
  const channel = transcribingReceivedMedia ? 'web' : selectedChannel ?? defaultChannel;
  const query = filter.trim().toLowerCase();
  const results: INodeListSearchResult['results'] = [];
  for (const row of response.sessions) {
    const { id, name, provider, is_logged_in: connected } = object(row);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
    if (channel === 'web' && provider !== 'whatsapp_web' || channel === 'cloud' && provider !== 'whatsapp_cloud') continue;
    const label = typeof name === 'string' && name.trim() ? name.trim() : id;
    if (query && !label.toLowerCase().includes(query) && !id.toLowerCase().includes(query)) continue;
    results.push({
      value: id,
      name: label === id ? label : `${label} · ${id}`,
      description: isPortuguese
        ? connected === true ? 'Conectada' : 'Desconectada'
        : connected === true ? 'Connected' : 'Disconnected',
    });
  }
  results.sort((a, b) => a.name.localeCompare(b.name, isPortuguese ? portuguese : 'en'));
  return {results};
}

export function searchSessions(this: ILoadOptionsFunctions, filter = ''): Promise<INodeListSearchResult> {
  return listSessions.call(this, filter);
}

export function searchFallbackSessions(this: ILoadOptionsFunctions, filter = ''): Promise<INodeListSearchResult> {
  return listSessions.call(this, filter, 'web');
}

export function fallbackSessionsProperty(displayOptions: INodeProperties['displayOptions']): INodeProperties {
  return {
    displayName: 'Fallback Sessions',
    name: 'fallbackSessions',
    type: 'fixedCollection',
    default: {},
    description: 'Use a fallback from the same Waxum credential when the main session is offline before sending.',
    typeOptions: {multipleValues: true, multipleValueButtonText: 'Add Fallback Session'},
    displayOptions,
    options: [{
      name: 'sessions',
      displayName: 'Fallback Session',
      values: [
        {displayName: 'Session', name: 'sessionId', type: 'resourceLocator', required: true,
          default: {__rl: true, mode: 'list', value: ''}, modes: sessionModes.map(mode => mode.name === 'list'
            ? {...mode, typeOptions: {...mode.typeOptions, searchListMethod: 'searchFallbackSessions'}} : mode)},
        {displayName: 'Expected Sender Phone Number', name: 'expectedSenderPhone', type: 'string', default: '',
          description: 'Sender phone number with country code. Sending is blocked if a different number is connected to the session.'},
      ],
    }],
  };
}
