require('D:/goldenhope-electron/node_modules/dotenv').config({path:'D:/goldenhope-electron/.env'});
const { Pool } = require('D:/goldenhope-electron/node_modules/pg');
const pool = new Pool({host:'127.0.0.1',port:5433,user:'goldenhope',password:process.env.DB_PASSWORD,database:'goldenhope_db',options:'-c timezone=Asia/Manila'});

pool.query("SELECT member_status, EXTRACT(YEAR FROM renewal_date) AS yr, COUNT(*) AS cnt FROM members WHERE renewal_date IS NOT NULL GROUP BY member_status, yr ORDER BY member_status, yr", (err, res) => {
  if (err) { console.log('ERROR:', err.message); }
  else { console.log('Inactive renewal years:', JSON.stringify(res.rows)); }
  pool.end();
});