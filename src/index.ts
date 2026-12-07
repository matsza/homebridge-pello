import type { API } from 'homebridge';

import { PelloPlatform } from './platform';
import { PLATFORM_NAME } from './settings';

export = (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, PelloPlatform);
};
