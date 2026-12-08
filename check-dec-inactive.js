require('D:/goldenhope-electron/node_modules/dotenv').config({path:'D:/goldenhope-electron/.env'});
const { Pool } = require('D:/goldenhope-electron/node_modules/pg');
const pool = new Pool({host:'127.0.0.1',port:5433,user:'goldenhope',password:process.env.DB_PASSWORD,database:'goldenhope_db',options:'-c timezone=Asia/Manila'});

pool.query("SELECT EXTRACT(YEAR FROM renewal_date) AS yr, COUNT(*) AS cnt FROM members WHERE member_status='Inactive' AND renewal_date IS NOT NULL AND EXTRACT(MONTH FROM renewal_date) = 12 GROUP BY 1 ORDER BY 1", (err, res) => {
  if (err) { console.log('ERROR:', err.message); }
  else { console.log('Dec Inactive renewal years:', JSON.stringify(res.rows)); }
  pool.end();
});