const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(cors({
  origin: '*', // 允許所有來源連線，解決 127.0.0.1:5500 跨域問題
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type']
}));
app.use(express.json({ limit: '10mb' })); // 支援上傳照片圖片資料

// 記憶體資料庫：儲存用戶與化妝品庫存 (實務上可串接 MongoDB/PostgreSQL)
// 格式: { "user@gmail.com": [ product1, product2 ... ] }
const DATA_FILE = path.join(__dirname, 'userDataStore.json');
let userDataStore = {};
if (fs.existsSync(DATA_FILE)) {
  try {
    userDataStore = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    console.log('[系統啟動] 已從 userDataStore.json 載入歷史資料');
  } catch (e) {
    console.error('[錯誤] 讀取本地資料檔失敗:', e);
  }
}

// ==========================================================================
// 1. Gmail SMTP 郵件寄送器設定
// ==========================================================================
// 請在 .env 檔案中設定 SENDER_EMAIL 與 SENDER_PASSWORD (應用程式密碼)
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SENDER_EMAIL || 'your-system-email@gmail.com',
    pass: process.env.SENDER_PASSWORD || 'your-app-password'
  }
});

// 將使用者輸入轉成安全的 HTML 文字，避免商品名稱等內容破壞郵件版面。
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

// 核心發送郵件邏輯
async function sendExpiryEmail(userEmail, expiringProducts) {
  if (!process.env.SENDER_EMAIL || !process.env.SENDER_PASSWORD) {
    console.warn('[略過] 尚未設定 SENDER_EMAIL / SENDER_PASSWORD，無法寄送通知。');
    return false;
  }

  const productRows = expiringProducts.map(p => `
    <tr style="border-bottom: 1px solid #334155;">
      <td style="padding: 10px; color: #ffffff;"><b>${escapeHtml(p.brand)}</b> ${escapeHtml(p.name)}</td>
      <td style="padding: 10px; color: #f43f5e; font-weight: bold;">${escapeHtml(p.expiry)}</td>
      <td style="padding: 10px; color: #94a3b8;">${escapeHtml(p.zone || '未指定')}</td>
    </tr>
  `).join('');

  const mailOptions = {
    from: `"NOVERDUE 智慧管家" <${process.env.SENDER_EMAIL || 'your-system-email@gmail.com'}>`,
    to: userEmail,
    subject: `【NOVERDUE】您有 ${expiringProducts.length} 件化妝品即將過期提醒！`,
    html: `
      <div style="background-color: #0f172a; padding: 20px; font-family: sans-serif; color: #f8fafc; max-width: 600px; margin: auto; border-radius: 12px;">
        <h2 style="color: #38bdf8; margin-bottom: 10px;">NOVERDUE 到期提醒</h2>
        <p style="font-size: 14px; color: #cbd5e1;">親愛的會員您好，系統檢測到您有以下化妝品即將在 <b>30 天之內過期</b>，請記得優先使用或進行清理喔！</p>
        
        <table style="width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 14px; text-align: left;">
          <thead>
            <tr style="background-color: #1e293b; color: #94a3b8;">
              <th style="padding: 10px;">商品名稱</th>
              <th style="padding: 10px;">有效期限</th>
              <th style="padding: 10px;">收納區域</th>
            </tr>
          </thead>
          <tbody>
            ${productRows}
          </tbody>
        </table>

        <p style="font-size: 12px; color: #64748b; margin-top: 20px; text-align: center;">
          此信件由 NOVERDUE 智慧管理系統自動發送，請勿直接回覆。
        </p>
      </div>
    `
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[成功] 已發送過期提醒郵件至：${userEmail}`);
    return true;
  } catch (error) {
    console.error(`[失敗] 發送郵件至 ${userEmail} 發生錯誤:`, error.message);
    return false;
  }
}

// 掃描並檢查使用者過期商品的函式（可指定單一 targetEmail，未指定則掃描全部）
async function checkAndNotifyAllUsers(targetEmail = null) {
  console.log('[排程啟動] 開始掃描化妝品過期狀態...');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const emails = targetEmail ? [targetEmail] : Object.keys(userDataStore);

  const notifications = emails.map(async email => {
    const products = userDataStore[email] || [];
    const expiringProducts = products.filter(p => {
      if (!p || !p.expiry || p.status === 'finished' || typeof p.expiry !== 'string') return false;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.expiry)) return false;
      const [y, m, d] = p.expiry.split('-').map(Number);
      const expDate = new Date(y, m - 1, d);
      if (expDate.getFullYear() !== y || expDate.getMonth() !== m - 1 || expDate.getDate() !== d) return false;
      expDate.setHours(0, 0, 0, 0);
      const diffDays = Math.round((expDate - today) / 86400000);
      return diffDays >= 0 && diffDays <= 30;
    });

    if (expiringProducts.length > 0) {
      return await sendExpiryEmail(email, expiringProducts);
    }
    return false;
  });

  const results = await Promise.all(notifications);
  return { attempted: results.filter(Boolean).length };
}

// ==========================================================================
// 2. 定時任務 (Cron Job)
// 語法: 秒 分 時 日 月 星期 (每天早上 09:00 自動執行)
// ==========================================================================
cron.schedule('0 0 9 * * *', () => {
  checkAndNotifyAllUsers().catch(error => console.error('[排程錯誤]', error));
});

// ==========================================================================
// 3. API 路由與前端資料同步接口
// ==========================================================================

// 前端同步備份產品資料至後端 API
app.post('/api/sync', (req, res) => {
  const { email, products } = req.body;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail) || !Array.isArray(products)) {
    return res.status(400).json({ success: false, message: '參數不正確' });
  }

  userDataStore[normalizedEmail] = products;
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(userDataStore, null, 2), 'utf8');
  } catch (err) {
    console.error('[錯誤] 寫入本地資料檔失敗:', err);
  }
  console.log(`[資料同步] 使用者 ${normalizedEmail} 已更新 ${products.length} 筆商品資料`);
  res.json({ success: true, message: '資料同步完成' });
});

// 讓前端登入後可以從後端把原本的資料讀回來
app.get('/api/data', (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Email 格式不正確' });
  }

  const products = userDataStore[email] || null;
  res.json({
    success: true,
    products: products
  });
});

// 手動觸發測試 API (僅針對傳入的 email 發送)
app.post('/api/test-notify', (req, res) => {
  const rawEmail = req.body && req.body.email;
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(email) || !userDataStore[email]) {
    return res.status(400).json({ success: false, message: '未找到該 Email 的商品紀錄，請先進行同步' });
  }

  checkAndNotifyAllUsers(email)
    .then(result => {
      res.json({
        success: true,
        message: result.attempted
          ? `已成功寄出 ${result.attempted} 封通知`
          : '目前沒有符合條件的商品，或郵件服務尚未設定'
      });
    })
    .catch(error => {
      console.error('[測試通知錯誤]', error);
      res.status(500).json({ success: false, message: '測試通知執行失敗' });
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 NOVERDUE 後端服務已啟動於 http://localhost:${PORT}`);
});
