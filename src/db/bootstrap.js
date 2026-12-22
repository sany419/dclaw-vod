import { config } from '../config.js';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { hashPassword } from '../lib/password.js';

const DEFAULT_SETTINGS = {
  site_name: 'DClaw 影库',
  site_subtitle: '私人影视，随时开播',
  site_keywords: '影视,电影,电视剧,在线观看',
  site_description: '自建影视站点，片库由站长维护。',
  site_icp: '',
  site_announcement: '',
  player_notice: '',
};

/** 首次启动时写入默认管理员与站点设置 */
export function bootstrap() {
  const db = getDb();

  const adminCount = db.prepare('SELECT COUNT(*) AS n FROM admins').get().n;
  if (adminCount === 0) {
    let password = config.adminPassword;
    let generated = false;
    if (!password) {
      // 没给密码就生成一个强密码并打印到日志
      password = generatePassword();
      generated = true;
    }
    db.prepare(
      'INSERT INTO admins (username, password_hash, nickname, role) VALUES (?, ?, ?, ?)',
    ).run(config.adminUser, hashPassword(password), '站长', 'admin');

    if (generated) {
      console.log('\n' + '='.repeat(58));
      console.log('  首次启动，已创建管理员账号');
      console.log(`  用户名：${config.adminUser}`);
      console.log(`  密  码：${password}`);
      console.log('  请登录后台后立即修改密码');
      console.log('='.repeat(58) + '\n');
      // 只标记需要改密码，不在数据库里留存明文
      setSetting('must_change_password', '1');
    }
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (getSetting(key, null) === null) setSetting(key, value);
  }

  // 首次初始化给出一个默认分类，避免前后台空白
  const catCount = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
  if (catCount === 0) {
    const insert = db.prepare(
      'INSERT INTO categories (name, slug, parent_id, sort, show_on_home) VALUES (?, ?, NULL, ?, 1)',
    );
    const seeds = [
      ['电影', 'movie', 1],
      ['电视剧', 'tv', 2],
      ['动漫', 'anime', 3],
      ['综艺', 'variety', 4],
    ];
    seeds.forEach(([name, slug, sort]) => insert.run(name, slug, sort));
  }
}

function generatePassword(length = 10) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
