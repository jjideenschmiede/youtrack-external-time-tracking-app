import type {HostAPI} from '../../../@types/globals';
import {initCache} from './cache';

export async function registerHost(appApi?: Parameters<typeof YTApp.register>[0]): Promise<HostAPI> {
  const host = await YTApp.register(appApi);
  await initCache(host);
  return host;
}
