/* ==========================================================================
   NOVERDUE V2.1 - BACKEND NODE.JS + MONGODB ATLAS + GMAIL NOTIFICATION ENGINE
   ========================================================================== */
   require('dotenv').config();
   const express = require('express');
   const cors = require('cors');
   const nodemailer = require('nodemailer');
   const cron = require('node-cron');
   const mongoose = require('mongoose');
   
   const app = express();
   const PORT = process.env.PORT || 3000;
   
   app.use(cors());
   app.use(express.json({ limit: '15mb' }));
   app.use(express.static(__dirname));
   
   // 連接 MongoDB Atlas 永久雲端資料庫
   const MONGODB_URI = process.env.MONGODB_URI;
   if (MONGODB_URI) {
     mongoose.connect(MONGODB_URI)
       .then(() => console.log('[Database] 已成功連線至 MongoDB Atlas 雲端資料庫'))
       .catch(err => console.error('[Database] MongoDB 連線失敗:', err));
   } else {
     console.warn('[Database] 尚未設定 MONGODB_URI 環境變數');
   }
   
   // 定義使用者雲端同步資料 Schema（完整支援 V2.1 PAO、CPU、等級徽章與社群資料）
   const userSyncSchema = new mongoose.Schema({
     email: { type: String, required: true, unique: true },
     products: { type: Array, default: [] },
     collections: { type: Array, default: ['全部', '日常必備', '底妝精選', '晚間修護'] },
     gamification: { type: mongoose.Schema.Types.Mixed, default: {} },
     communityReviews: { type: Array, default: [] },
     trust: { type: mongoose.Schema.Types.Mixed, default: {} },
     lastSync: { type: Date, default: Date.now },
     notifiedLog: { type: Map, of: String, default: {} }
   });
   
   const UserSync = mongoose.models.UserSync || mongoose.model('UserSync', userSyncSchema);
   
   // 設定 Nodemailer Gmail SMTP 寄信器
   const transporter = nodemailer.createTransport({
     service: 'gmail',
     auth: {
       user: process.env.GMAIL_USER,
       pass: process.env.GMAIL_APP_PASS
     }
   });
   
   // 1. 接收前端即時資料同步 API（寫入 MongoDB Atlas）
   app.post('/api/sync', async (req, res) => {
     const { email, products, collections, gamification, communityReviews, trust } = req.body;
     if (!email) {
       return res.status(400).json({ error: '缺少會員 Email 帳號' });
     }
   
     try {
       const updatePayload = {
         products: products || [],
         lastSync: new Date()
       };
       if (Array.isArray(collections)) updatePayload.collections = collections;
       if (gamification) updatePayload.gamification = gamification;
       if (Array.isArray(communityReviews)) updatePayload.communityReviews = communityReviews;
       if (trust) updatePayload.trust = trust;
   
       await UserSync.findOneAndUpdate(
         { email },
         { $set: updatePayload },
         { upsert: true, new: true }
       );
       console.log(`[Sync] 已將會員 ${email} 的資料永久同步至 MongoDB（商品數：${(products || []).length}）`);
       res.json({ status: 'ok', message: '已同步至雲端 MongoDB 與通知系統' });
     } catch (err) {
       console.error('[Sync Error]', err);
       res.status(500).json({ error: '雲端資料庫寫入失敗' });
     }
   });
   
   // 2. 讀取會員雲端資料 API（從 MongoDB Atlas 恢復）
   app.get('/api/data', async (req, res) => {
     const { email } = req.query;
     if (!email) {
       return res.status(400).json({ error: '缺少會員 Email 參數' });
     }
   
     try {
       const record = await UserSync.findOne({ email });
       if (!record) {
         return res.json({
           products: [],
           collections: ['全部', '日常必備', '底妝精選', '晚間修護'],
           gamification: null,
           communityReviews: []
         });
       }
       res.json({
         products: record.products || [],
         collections: record.collections || ['全部', '日常必備', '底妝精選', '晚間修護'],
         gamification: record.gamification || null,
         communityReviews: record.communityReviews || []
       });
     } catch (err) {
       console.error('[Fetch Data Error]', err);
       res.status(500).json({ error: '雲端資料庫讀取失敗' });
     }
   });
   
   // 3. 檢查單一會員是否需要發送效期提醒信件（支援 PAO 實際到期日）
   async function checkAndNotifyUser(userRecord) {
     const { email, products } = userRecord;
     if (!email || !Array.isArray(products)) return;
   
     const today = new Date();
     today.setHours(0, 0, 0, 0);
     const todayStr = today.toISOString().slice(0, 10);
   
     if (!userRecord.notifiedLog) {
       userRecord.notifiedLog = new Map();
     }
   
     const expiringItems = [];
     let hasNewNotification = false;
   
     products.forEach((p) => {
       if (p.status !== 'using') return;
       const targetExpiry = p.effectiveExpiry || p.expiry;
       if (!targetExpiry) return;
   
       const expDate = new Date(targetExpiry);
       const diffDays = Math.ceil((expDate - today) / (1000 * 60 * 60 * 24));
       const logKey = `${p.id}_${todayStr}`;
   
       if (diffDays <= 30 && !userRecord.notifiedLog.get(logKey)) {
         expiringItems.push({ ...p, effectiveExpiry: targetExpiry, diffDays });
         userRecord.notifiedLog.set(logKey, 'sent');
         hasNewNotification = true;
       }
     });
   
     if (expiringItems.length > 0 && process.env.GMAIL_USER && process.env.GMAIL_APP_PASS) {
       const itemListHtml = expiringItems.map((item) => {
         const statusText = item.diffDays < 0
           ? `<span style="color:#ff453a;font-weight:bold;">已過期 ${Math.abs(item.diffDays)} 天</span>`
           : `<span style="color:#ffd60a;font-weight:bold;">剩餘 ${item.diffDays} 天到期</span>`;
         const paoLabel = item.openedDate && item.paoMonths ? `（開封 PAO ${item.paoMonths}M 倒數）` : '';
         return `
           <li style="margin-bottom:12px;padding:12px;background:#1c1c1e;border-radius:10px;border:1px solid #2c2c2e;">
             <div style="font-size:12px;color:#8e8e93;text-transform:uppercase;">${item.brand} ${paoLabel}</div>
             <div style="font-size:15px;color:#ffffff;font-weight:bold;margin:4px 0;">${item.name}</div>
             <div style="font-size:12px;color:#d1d1d6;">實際到期日：${item.effectiveExpiry} ｜ ${statusText}</div>
           </li>
         `;
       }).join('');
   
       const mailOptions = {
         from: `"NOVERDUE 智慧美妝管家" <${process.env.GMAIL_USER}>`,
         to: email,
         subject: `【NOVERDUE 效期提醒】您有 ${expiringItems.length} 件美妝商品即將過期！`,
         html: `
           <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:520px;margin:0 auto;background:#0a0a0c;color:#f5f5f7;padding:28px;border-radius:20px;border:1px solid #2c2c2e;">
             <div style="font-size:11px;letter-spacing:3px;color:#8e8e93;">NOVERDUE BEAUTY ARCHIVE</div>
             <h2 style="font-size:20px;font-weight:500;margin:8px 0 16px;">您的美妝商品效期提醒</h2>
             <p style="font-size:13px;color:#a1a1aa;line-height:1.6;">
               系統偵測到您的化妝包中有以下商品已進入 30 天賞味倒數（含開封後 PAO 效期計算），建議優先安排於日常妝容中使用：
             </p>
             <ul style="list-style:none;padding:0;margin:20px 0;">
               ${itemListHtml}
             </ul>
             <div style="font-size:11px;color:#8e8e93;margin-top:24px;border-top:1px solid #2c2c2e;padding-top:14px;">
               此信件由 NOVERDUE 雲端提醒系統自動發送。
             </div>
           </div>
         `
       };
   
       try {
         await transporter.sendMail(mailOptions);
         if (hasNewNotification) await userRecord.save();
         console.log(`[Mail] 已成功寄送效期提醒信件至 ${email}`);
       } catch (err) {
         console.error(`[Mail Error] 寄送至 ${email} 失敗:`, err.message);
       }
     }
   }
   
   // 4. 手動測試發信端點
   app.post('/api/test-notify', async (req, res) => {
     const { email } = req.body;
     if (!email) return res.status(400).json({ error: '缺少 email' });
     try {
       const userRecord = await UserSync.findOne({ email });
       if (!userRecord) return res.status(404).json({ error: '雲端資料庫找不到該用戶資料' });
       await checkAndNotifyUser(userRecord);
       res.json({ status: 'ok', message: `已觸發檢查並發送至 ${email}` });
     } catch (err) {
       res.status(500).json({ error: '測試發信失敗' });
     }
   });
   
   // 5. 排程任務：每天早上 09:00 自動檢查所有 MongoDB 會員的過期商品
   cron.schedule('0 9 * * *', async () => {
     console.log('[Cron] 開始執行每日美妝商品效期檢查...');
     try {
       const allUsers = await UserSync.find({});
       for (const userRecord of allUsers) {
         await checkAndNotifyUser(userRecord);
       }
     } catch (err) {
       console.error('[Cron Error]', err);
     }
   });
   
   app.listen(PORT, () => {
     console.log(`NOVERDUE 雲端提醒伺服器運行於 http://localhost:${PORT}`);
   });