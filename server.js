const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const { MongoClient } = require('mongodb');
require('dotenv').config();

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type']
}));
app.use(express.json({ limit: '10mb' }));

// ==========================================================================
// 0. MongoDB 雲端資料庫連線設定
// ==========================================================================
const MONGODB_URI = process.env.MONGODB_URI;
let usersCollection = null;

async function connectDB() {
  if (!MONGODB_URI) {
    console.warn('[警告] 尚未設定 MONGODB_URI，資料將無法永久保存！');
    return;
  }
  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    const db = client.db('noverdue');
    usersCollection = db.collection('user_products');
    console.log('[系統啟動] 已成功連線至 MongoDB 雲端資料庫');
  } catch (err) {
    console.error('[錯誤] 連線 MongoDB 失敗:', err);
  }
}

// ==========================================================================
// 1. Gmail SMTP 郵件寄送器設定
// ==========================================================================
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SENDER_EMAIL || 'your-system-email@gmail.com',
    pass: process.env.SENDER_PASSWORD || 'your-app-password'
  }
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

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
          <tbody>${productRows}</tbody>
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

async function checkAndNotifyAllUsers(targetEmail = null) {
  if (!usersCollection) return { attempted: 0 };
  console.log('[排程啟動] 開始掃描化妝品過期狀態...');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const query = targetEmail ? { email: targetEmail } : {};
  const allUsers = await usersCollection.find(query).toArray();

  const notifications = allUsers.map(async userDoc => {
    const products = userDoc.products || [];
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
      return await sendExpiryEmail(userDoc.email, expiringProducts);
    }
    return false;
  });

  const results = await Promise.all(notifications);
  return { attempted: results.filter(Boolean).length };
}

// ==========================================================================
// 2. 定時任務 (Cron Job)
// ==========================================================================
cron.schedule('0 0 9 * * *', () => {
  checkAndNotifyAllUsers().catch(error => console.error('[排程錯誤]', error));
});

// ==========================================================================
// 3. API 路由與前端資料同步接口
// ==========================================================================
app.post('/api/sync', async (req, res) => {
  const { email, products } = req.body;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail) || !Array.isArray(products)) {
    return res.status(400).json({ success: false, message: '參數不正確' });
  }

  if (!usersCollection) {
    return res.status(503).json({ success: false, message: '資料庫尚未連線完成' });
  }

  try {
    await usersCollection.updateOne(
      { email: normalizedEmail },
      { $set: { email: normalizedEmail, products, updatedAt: new Date() } },
      { upsert: true }
    );
    console.log(`[資料同步] 使用者 ${normalizedEmail} 已寫入 MongoDB 共 ${products.length} 筆資料`);
    res.json({ success: true, message: '資料同步完成' });
  } catch (err) {
    console.error('[錯誤] 寫入資料庫失敗:', err);
    res.status(500).json({ success: false, message: '資料庫寫入失敗' });
  }
});

app.get('/api/data', async (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Email 格式不正確' });
  }

  if (!usersCollection) {
    return res.status(503).json({ success: false, message: '資料庫尚未連線完成' });
  }

  try {
    const userDoc = await usersCollection.findOne({ email });
    res.json({
      success: true,
      products: userDoc ? userDoc.products : null
    });
  } catch (err) {
    console.error('[錯誤] 讀取資料庫失敗:', err);
    res.status(500).json({ success: false, message: '資料庫讀取失敗' });
  }
});

app.post('/api/test-notify', async (req, res) => {
  const rawEmail = req.body && req.body.email;
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Email 格式不正確' });
  }

  try {
    const result = await checkAndNotifyAllUsers(email);
    res.json({
      success: true,
      message: result.attempted
        ? `已成功寄出 ${result.attempted} 封通知`
        : '目前沒有符合條件的商品，或郵件服務尚未設定'
    });
  } catch (error) {
    console.error('[測試通知錯誤]', error);
    res.status(500).json({ success: false, message: '測試通知執行失敗' });
  }
});

const PORT = process.env.PORT || 3000;
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`🚀 NOVERDUE 後端服務已啟動於 http://localhost:${PORT}`);
  });
});