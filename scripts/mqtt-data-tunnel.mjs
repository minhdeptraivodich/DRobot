import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const origin = 'http://127.0.0.1:3100';
const policy = fileURLToPath(new URL('./mqtt-data-tunnel-policy.yml', import.meta.url));
const bundled = fileURLToPath(new URL('../.tools/ngrok.exe', import.meta.url));
const downloaded = join(homedir(), 'Downloads', 'ngrok-v3-stable-windows-amd64', 'ngrok.exe');

async function main() {
  if (!existsSync(policy)) throw new Error('Thiếu file chính sách chỉ đọc. Không mở tunnel.');
  let health;
  try {
    health = await fetch(`${origin}/api/status`, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(4000) });
  } catch {}
  if (health?.status !== 401 || !/^Basic realm="Robot Data Server"(?:,|$)/i.test(health.headers.get('www-authenticate') ?? '')) {
    throw new Error('Không thấy Web dữ liệu có đăng nhập tại cổng 3100. Hãy mở start_mqtt_data_server.bat trước.');
  }

  const binary = [bundled, downloaded].find(existsSync) ?? 'ngrok.exe';
  console.log('Chia sẻ Web dữ liệu cổng 3100 (chỉ xem và tải CSV).');
  console.log('Sao chép link HTTPS ở dòng Forwarding. Nhấn Ctrl+C để tắt link.');
  const tunnel = spawn(binary, ['http', origin, '--traffic-policy-file', policy, '--inspect=false'], { stdio: 'inherit' });
  tunnel.once('error', error => {
    console.error(error.code === 'ENOENT'
      ? 'Không thấy ngrok.exe. Đặt ngrok.exe vào thư mục .tools hoặc cài ngrok vào PATH.'
      : `Không mở được ngrok (${error.code ?? 'lỗi hệ thống'}).`);
    process.exitCode = 1;
  });
  tunnel.once('exit', code => { process.exitCode = code ?? 0; });
}

try { await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
