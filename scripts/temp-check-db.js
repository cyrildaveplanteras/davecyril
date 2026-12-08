require('dotenv').config({ path: 'D:/goldenhope-electron/.env' });
const { Pool } = require('D:/goldenhope-electron/node_modules/pg');
const pool = new Pool({ host: process.env.DB_HOST, port: +process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, options: '-c timezone=Asia/Manila' });

async function main() {
  // Simple test: just count inactive Dec members
  try {
    const [r] = await pool.query('SELECT COUNT(*)::int AS cnt FROM members WHERE member_status=\\'Inactive\\' AND renewal_date IS NOT NULL');
    console.log('Inactive members with renewal_date:', r.rows[0].cnt);
  } catch(e) {
    console.log('error 1:', e.message);
  }
  
  // Check Dec renewal dates using extract
  try {
    const [r] = await pool.query(`SELECT EXTRACT(YEAR FROM renewal_date)::int AS yr, COUNT(*)::int AS cnt FROM members WHERE member_status=\\'Inactive\\' AND renewal_date IS NOT NULL AND EXTRACT(MONTH FROM renewal_date) = 12 GROUP BY 1 ORDER BY 1`);
    console.log('Dec inactive by year:', JSON.stringify(r.rows));
  } catch(e) {
    console.log('error 2:', e.message);
  }
  
  // Check if backup table exists
  try {
    const [r] = await pool.query("SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='members_renewal_backup') AS exists");
    console.log('backup table exists:', r.rows[0].exists);
  } catch(e) {
    console.log('error 3:', e.message);
  }
  
  // Simple count of all renewal dates
  try {
    const [r] = await pool.query(`SELECT EXTRACT(YEAR FROM renewal_date)::int AS yr, COUNT(*)::int AS cnt FROM members WHERE renewal_date IS NOT NULL GROUP BY 1 ORDER BY 1`);
    console.log('All renewal years:', JSON.stringify(r.rows));
  } catch(e) {
    console.log('error 4:', e.message);
  }
  
  await pool.end();
}

main().catch(e => { console.error('ERR:', e.message); process.exit(1); });