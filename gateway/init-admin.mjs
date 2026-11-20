import path from 'node:path';
import { createStore } from './lib/store.mjs';
import { hashPassword } from './lib/auth.mjs';

const [username, password] = process.argv.slice(2);
if (!username || !password) {
  console.error('用法: node gateway/init-admin.mjs <用户名> <密码>');
  process.exit(1);
}
if (password.length < 6) {
  console.error('密码至少 6 位');
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, '..');
const dataDir = process.env.GW_DATA_DIR ? path.resolve(process.env.GW_DATA_DIR) : path.join(root, 'data');
const store = createStore(path.join(dataDir, 'platform'));

if (store.findByName(username)) {
  console.error(`用户名 ${username} 已存在`);
  process.exit(1);
}

store.addUser({
  id: store.newId(),
  username,
  passwordHash: hashPassword(password),
  role: 'admin',
  note: '',
  enabled: true,
  createdAt: Date.now(),
});
console.log(`管理员 ${username} 创建成功`);