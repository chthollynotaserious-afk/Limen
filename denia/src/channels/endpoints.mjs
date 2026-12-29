import {listenLocal} from '../console.mjs';

export async function openEndpoints(core,config,service) {
  const active=[],ports={};
  async function add(key,open) {
    const endpoint=await open;
    active.push(endpoint);
    ports[key]=endpoint.port;
  }
  async function close() {
    await Promise.all(active.map(endpoint=>endpoint.close()));
  }
  try {
    if (config.consolePort!==undefined) await add('console',listenLocal(core,config.consolePort));
    if (config.appPort!==undefined) {
      const {listenApp}=await import("./phone.mjs");
      await add("app",listenApp(core,config));
    }
    if (config.toolsPort!==undefined) {
      const {listenTools}=await import("./mcp.mjs");
      await add("tools",listenTools(core,config));
    }
    if (config.adminPort!==undefined) {
      const {listenAdmin}=await import('./admin.mjs');
      await add('admin',listenAdmin(core,config,service));
    }
    return {ports,close};
  } catch(error) {await close();throw error;}
}
