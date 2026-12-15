import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { privateHost } from './camera.mjs';

export function cameraAtIp(config, ip) {
  if (!privateHost(ip)) return undefined;
  const url = new URL(config?.url || 'http://192.168.1.1:8080/video');
  url.hostname = ip;
  return { ...config, url };
}

export async function readCameraIp(file) {
  try {
    const { ip } = JSON.parse(await readFile(file, 'utf8'));
    if (!privateHost(ip)) throw new Error('Địa chỉ camera đã lưu không hợp lệ.');
    return ip;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function saveCameraIp(file, ip) {
  const temp = `${file}.${randomBytes(7).toString('hex')}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ ip }) + '\n', { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
