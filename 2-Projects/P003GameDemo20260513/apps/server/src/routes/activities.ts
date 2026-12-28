import { Hono } from 'hono';
import { resolve } from 'node:path';
import { z } from 'zod';
import { configStore } from '../config-store.js';
import { verifyDeviceCredential } from '../device-credential.js';
import { deviceRegistryStore } from '../device-registry-store.js';
import { getTokenUser, isAdminRole, isValidToken } from './auth.js';
import { ActivityStore } from '../activities/store.js';
import { download, upload } from '../activities/files.js';
import { ActivityError, channel, command, digest, draft, id, reportRequest, resolveRequest } from '../activities/protocol.js';

async function json(request: Request, max = 8192) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (!reader) throw new ActivityError(400,'invalid_request');
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new ActivityError(413,'too_large');
    }
    chunks.push(part.value);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { throw new ActivityError(400,'invalid_request'); }
}

function baseRoute() {
  const route = new Hono<{Variables:{principal:string}}>();
  route.use('*',async (c,next) => {
    c.header('Cache-Control','private, no-store');
    await next();
  });
  route.onError((err,c) => {
    if (err instanceof ActivityError) return c.json({error:err.message},err.status);
    if (err instanceof z.ZodError) return c.json({error:'invalid_request'},400);
    console.error('[activities] request failed',err.name,(err as NodeJS.ErrnoException).code);
    return c.json({error:'unavailable'},503);
  });
  return route;
}

export function activityRoutes(store: ActivityStore) {
  const device = baseRoute();
  device.use('*',async (c,next) => {
    const cred = await verifyDeviceCredential(c.req.header('authorization'),process.env.AUTH_JWT_SECRET || '');
    if (!cred) return c.json({error:'unauthorized'},401);
    const rec = deviceRegistryStore.get(cred.sn);
    const permitted = rec ? rec.status === 'active' :
      (process.env.DEVICE_SN_ALLOW || '').split(',').some(value => value.trim() === cred.sn);
    if (!permitted) return c.json({error:'forbidden'},403);
    c.set('principal',cred.sn);
    await next();
  });
  device.post('/resolve',async c => {
    const query = resolveRequest.parse(await json(c.req.raw));
    return c.json(store.resolve(c.get('principal'),query));
  });
  device.get('/files/:release/:name',c => {
    const name = c.req.param('name');
    if (!name.endsWith('.zip')) throw new ActivityError(404,'not_found');
    const file = store.authorizeFile(c.get('principal'),id.parse(c.req.param('release')),digest.parse(name.slice(0,-4)));
    return download(store.dir,file,c.req.raw);
  });
  device.post('/report',async c => {
    const report = reportRequest.parse(await json(c.req.raw));
    const status = store.report(c.get('principal'),report);
    return status === 'conflict' ? c.json({error:'event_conflict'},409) : c.json({status});
  });

  const admin = baseRoute();
  admin.use('*',async (c,next) => {
    const token = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization')?.trim() ?? '')?.[1];
    if (!token || !isValidToken(token)) return c.json({error:'unauthorized'},401);
    const actor = getTokenUser(token);
    if (!actor || !isAdminRole(token)) return c.json({error:'forbidden'},403);
    c.set('principal',actor);
    await next();
  });
  admin.get('/state',c => c.json(store.state(channel.parse(c.req.query('channel')))));
  admin.put('/uploads/:kind',async c => {
    const kind = z.enum(['entry','content']).parse(c.req.param('kind'));
    const file = await upload(store.dir,kind,c.req.raw);
    return c.json(store.saveFile(c.get('principal'),file),201);
  });
  admin.post('/releases',async c => {
    const release = draft.parse(await json(c.req.raw));
    return c.json(store.create(c.get('principal'),release),201);
  });
  admin.post('/commands',async c => {
    const cmd = command.parse(await json(c.req.raw,64*1024));
    return c.json(store.command(c.get('principal'),cmd));
  });
  return {admin,device};
}

export const activities = activityRoutes(new ActivityStore(configStore,
  resolve(process.env.ACTIVITIES_DIR?.trim() || './data/activities')));
