import { randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
async function readHidden(prompt) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    console.error('Hãy chạy lệnh trong Terminal tương tác (TTY), không truyền mật khẩu qua tham số dòng lệnh.');
    process.exit(1);
  }
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const handle = key => {
      if (key === '\u0003') { cleanup(); reject(new Error('Đã hủy.')); return; }
      if (key === '\r' || key === '\n') { cleanup(); process.stdout.write('\n'); resolve(value); return; }
      if (key === '\u007f' || key === '\b') {
        if (value.length) { value = value.slice(0, -1); process.stdout.write('\b \b'); }
        return;
      }
      if (key.length === 1 && key >= ' ' && key !== '\u007f') { value += key; process.stdout.write('*'); }
    };
    const cleanup = () => { process.stdin.off('data', handle); process.stdin.setRawMode(false); process.stdin.pause(); };
    process.stdin.on('data', handle);
  });
}

try {
  const password = await readHidden('Nhập mật khẩu quản trị (ít nhất 12 ký tự): ');
  if (password.length < 12) throw new Error('Mật khẩu phải dài ít nhất 12 ký tự.');
  const confirm = await readHidden('Nhập lại mật khẩu: ');
  if (password !== confirm) throw new Error('Hai mật khẩu không trùng nhau.');
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, 64);
  process.stdout.write('\nDán hai dòng sau vào backend/.env (không chia sẻ):\n');
  process.stdout.write(`AUTH_USERNAME=admin\nAUTH_PASSWORD_HASH=scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}\n`);
  process.stdout.write('\nĐổi AUTH_USERNAME=admin nếu muốn dùng tên tài khoản khác.\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Không thể tạo mật khẩu.');
  process.exitCode = 1;
}
