require('D:/goldenhope-electron/node_modules/dotenv').config({path:'D:/goldenhope-electron/.env'});
const { Pool } = require('D:/goldenhope-electron/node_modules/pg');
const pool = new Pool({host:'127.0.0.1',port:5433,user:'goldenhope',password:process.env.DB_PASSWORD,database:'goldenhope_db',options:'-c timezone=Asia/Manila'});

pool.query("SELECT \"Id\", af_no, full_name, registration_date, renewal_date, member_status FROM members WHERE registration_date >= '2025-12-01' AND registration_date < '2026-01-01' AND renewal_date IS NOT NULL ORDER BY full_name LIMIT 20", (err, res) => {
  if (err) { console.log('ERROR:', err.message); }
  else { console.log('Dec 2025 registrants (first 20):', JSON.stringify(res.rows)); }
  pool.end();
});