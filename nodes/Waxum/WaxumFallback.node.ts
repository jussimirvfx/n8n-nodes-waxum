import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { WaxumV5 } from './WaxumV5';
import { apiBase, fail, object, sessionPath, WaxumError } from './transport';
import { addLanguageSelector } from './localization';
import { searchFallbackSessions, sessionModes } from './sessionOptions';
import { readFallback, withExecutionOverrides } from './fallbackConnection';

export class WaxumFallback implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Waxum Fallback',
    name: 'waxumFallback',
    icon: 'file:waxum.svg',
    group: ['output'],
    version: 1,
    description: 'Send the original Waxum message through a reserve session',
    defaults: {name: 'Waxum Fallback'},
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{name: 'waxumApi', required: true}],
    properties: [
      {displayName:'Fallback Session', name:'sessionId', type:'resourceLocator', required:true,
        default:{__rl:true,mode:'list',value:''}, modes:sessionModes.map(mode => mode.name === 'list'
          ? {...mode,typeOptions:{...mode.typeOptions,searchListMethod:'searchFallbackSessions'}} : mode)},
    ],
  };

  methods = {listSearch: {searchFallbackSessions}};

  constructor() {
    addLanguageSelector(this);
  }

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const node = this.getNode();
    if (node.retryOnFail) throw new NodeOperationError(node, 'Disable Retry On Fail on the Waxum Fallback node.');
    const credentials = await this.getCredentials('waxumApi');
    const base = apiBase(String(credentials.baseUrl));
    const token = String(credentials.apiToken ?? '');
    const items = this.getInputData();
    const result: INodeExecutionData[] = [];
    const flow = this.getContext('flow');

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        const {parameters, signature, primarySession} = readFallback(this, item.json, base, token);
        const selected = this.getNodeParameter('sessionId', i, '');
        const sessionId = typeof selected === 'string' ? selected : String(object(selected).value ?? '');
        sessionPath(sessionId);
        if (sessionId === primarySession) fail('DUPLICATE_FALLBACK_SESSION', 'Choose a different Waxum session for fallback.');
        const claim = 'waxumFallback:' + signature;
        if (flow[claim]) fail('FALLBACK_ALREADY_HANDLED', 'This fallback has already been attempted in this execution.');
        flow[claim] = true;

        // Replay the resolved parameters through the normal send code with the reserve sender.
        const context = withExecutionOverrides(this, {
          getInputData: () => [item],
          getNode: () => ({...node, typeVersion: 7, onError: 'stopWorkflow'}),
          getNodeParameter: (name, _index, fallback) => name === 'sessionId' ? sessionId
            : name === 'fallbackSessions' ? {} : parameters[name] ?? fallback,
          continueOnFail: () => false,
        });
        const [[output]] = await WaxumV5.prototype.execute.call(context);
        if (!output) return fail('FALLBACK_RESULT_MISSING', 'Waxum did not return the fallback result. Check the original execution.');
        output.json.waxum = {...object(output.json.waxum), sessionId, fallbackFromSessionId: primarySession} as IDataObject;
        result.push({...output, pairedItem:{item:i}});
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The Waxum fallback failed.';
        const detail = new NodeOperationError(node, message, {itemIndex:i, description: error instanceof WaxumError ? error.code : undefined});
        if (!this.continueOnFail()) throw detail;
        result.push({json:{success:false,error:message,...(error instanceof WaxumError ? {code:error.code,uncertain:error.uncertain} : {})},
          pairedItem:{item:i},...(node.onError === 'continueErrorOutput' ? {error:detail} : {})});
      }
    }
    return [result];
  }
}
