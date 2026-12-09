import { WaxumV3 } from './WaxumV3.node';
import { sessionModes } from './sessionOptions';

export class WaxumV4 extends WaxumV3 {
  constructor() {
    super();
    this.description = {
      ...this.description,
      version: 4,
      properties: this.description.properties.map(property => property.name === 'sessionId'
        ? {...property, type: 'resourceLocator', default: {__rl: true, mode: 'list', value: ''},
            description: 'Select an authorized session or enter its ID', modes: sessionModes}
        : property),
    };
  }
}
