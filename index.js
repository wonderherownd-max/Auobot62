const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const admin = require('firebase-admin');
const { Telegraf, Markup } = require('telegraf');
const { ethers } = require('ethers');
const config = require('./config');

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// 1. INITIALIZATION & SECRETS
// ==========================================
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID ? process.env.ADMIN_ID.toString() : null;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const WITHDRAWAL_GROUP_ID = process.env.WITHDRAWAL_GROUP_ID;

let db = null;
try {
    const serviceAccount = JSON.parse(fs.readFileSync('/etc/secrets/firebase-admin-key.json', 'utf8'));
    if (!admin.apps.length) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    db = admin.firestore();
    console.log('✅ Firebase connected');
} catch (error) {
    console.error('❌ Firebase error:', error.message);
}

// Initialize Wallet
let hotWallet = null;
let provider = null;
try {
    const mnemonic = fs.readFileSync('/etc/secrets/wallet-secret.txt', 'utf8').trim();
    provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
    hotWallet = ethers.Wallet.fromPhrase(mnemonic, provider);
    console.log('✅ Hot Wallet Initialized:', hotWallet.address);
} catch (error) {
    console.error('❌ Wallet Error:', error.message);
}

if (!BOT_TOKEN) process.exit(1);
const bot = new Telegraf(BOT_TOKEN);

// ==========================================
// 2. SMART CACHE & UTILS
// ==========================================
const userCache = new Map();
const userSessions = new Map();
const adminSessions = new Map();
const spamProtection = new Map();
const lastBotMessage = new Map(); 
const verifyingUsers = new Set(); 
const pendingLargeWithdrawals = new Map(); // متغير جديد لطلبات السحب الكبيرة

// Separate collections for POL bot
const USERS_COLLECTION = 'users_pol'; 
const STATS_COLLECTION = 'stats_pol';

const formatAmount = (amt) => `${parseFloat(amt).toFixed(3)} POL`;
const escapeHtml = (text) => text ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';

// Keyboards (Persistent as requested)
const kb = (rows) => Markup.keyboard(rows).resize().persistent();

const mainKeyboard = kb([
    ['💰 Balance'],
    ['🔗 Referral', '💸 Withdraw'],
    ['📜 History', '⚙️ Settings']
]);

const settingsKeyboard = kb([
    ['💾 Save/Change Wallet', '🔙 Back to Menu']
]);

const backKeyboard = kb([
    ['🔙 Back to Menu']
]);

const withdrawKeyboard = kb([
    ['🔙 Cancel']
]);

const adminKeyboard = kb([
    ['📊 Statistics', '👥 Find User'],
    ['💵 Add Balance', '📢 Broadcast'],
    ['🔙 Exit Admin']
]);

// تم إزالة زر العودة للقائمة من هنا (فقط زر التحقق)
const verifyKeyboard = kb([
    ['✅ Verify Membership']
]);

// Utils
async function sendTracked(chatId, text, keyboard) {
    const key = chatId.toString();
    const msg = await bot.telegram.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(keyboard || {})
    });
    lastBotMessage.set(key, msg.message_id);
    return msg;
}

const smartSend = (ctx, text, keyboard) => sendTracked(ctx.chat.id, text, keyboard);

async function cleanUserMsg(ctx) {
    return;
}

async function getUser(userId) {
    userId = userId.toString();
    if (userCache.has(userId)) return userCache.get(userId);
    if (!db) return null;
    const doc = await db.collection(USERS_COLLECTION).doc(userId).get();
    if (doc.exists) {
        const data = doc.data();
        userCache.set(userId, data);
        return data;
    }
    return null;
}

async function updateCacheAndDb(userId, data, immediate = false) {
    userId = userId.toString();
    const user = userCache.get(userId);
    if (user) Object.assign(user, data);
    if (db && immediate) {
        await db.collection(USERS_COLLECTION).doc(userId).update(data);
    }
}

async function getMissingChannels(userId) {
    const missing = [];
    for (const ch of config.REQUIRED_CHANNELS) {
        try {
            const member = await bot.telegram.getChatMember(ch.username, Number(userId));
            if (!['member', 'administrator', 'creator'].includes(member.status)) {
                missing.push(ch);
            }
        } catch (e) { 
            console.error(`Channel check failed for ${ch.username}:`, e.message);
            missing.push(ch); 
        }
    }
    return missing;
}

// ==========================================
// 3. WALLET & PAYOUT UTILS
// ==========================================
async function getHotWalletBalance() {
    if (!hotWallet || !provider) return 0;
    try {
        const balance = await provider.getBalance(hotWallet.address);
        return parseFloat(ethers.formatEther(balance));
    } catch (error) {
        return 0;
    }
}

async function sendPayout(toAddress, amountPOL) {
    if (!hotWallet) return { success: false, error: 'Wallet not initialized' };
    try {
        const amountWei = ethers.parseEther(amountPOL.toString());
        const tx = await hotWallet.sendTransaction({ to: toAddress, value: amountWei });
        const receipt = await tx.wait(1);
        return { success: true, txHash: tx.hash, blockNumber: receipt.blockNumber };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

// Monitor Wallet Balance (Every 10 minutes)
setInterval(async () => {
    const balance = await getHotWalletBalance();
    const threshold = parseFloat(process.env.LOW_BALANCE_THRESHOLD || '2');
    
    if (balance < threshold && balance > 0) {
        if (ADMIN_ID) bot.telegram.sendMessage(ADMIN_ID, `⚠️ <b>Low Balance Alert!</b>\nCurrent: <b>${balance.toFixed(3)} POL</b>\nPlease refill the hot wallet:\n<code>${hotWallet.address}</code>`, { parse_mode: 'HTML' }).catch(() => {});
    } else if (balance === 0) {
        if (ADMIN_ID) bot.telegram.sendMessage(ADMIN_ID, `🚨 <b>CRITICAL:</b> Hot wallet is empty! Automatic withdrawals paused.`, { parse_mode: 'HTML' }).catch(() => {});
    }
}, 10 * 60 * 1000);

async function getVerificationMessage(userId, firstName) {
    const missing = await getMissingChannels(userId);
    if (missing.length === 0) return null;

    let channelList = '';
    config.REQUIRED_CHANNELS.forEach(ch => {
        const isMissing = missing.find(m => m.username === ch.username);
        const icon = isMissing ? '❌' : '✅';
        const link = `https://t.me/${ch.username.replace('@','')}`;
        channelList += `${icon} <a href="${link}">${ch.name}</a>\n`;
    });

    return `🚀 <b>Welcome to POL Airdrop!</b> 🚀\n` +
           `━━━━━━━━━━━━━━━━━━━━\n` +
           `🎁 Join our channels and get:\n` +
           `└ <b>Activated Account</b>\n\n` +
           `👥 Earn for every successful referral:\n` +
           `└ <b>+${formatAmount(config.APP_CONFIG.referralBonus)}</b>\n\n` +
           `⚡ Withdrawals are 100% FREE and FAST!\n` +
           `━━━━━━━━━━━━━━━━━━━━\n` +
           `⚠️ <b>Please join these channels to activate:</b>\n\n` +
           `${channelList}\n` +
           `<i>After joining, click "✅ Verify Membership" below.</i>`;
}

async function completeVerification(ctx, userId) {
    const cur = await getUser(userId);
    
    if (cur.isVerified) {
        await cleanUserMsg(ctx);
        return smartSend(ctx, 
            `👋 Welcome back, <b>${escapeHtml(ctx.from.first_name)}</b>!\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `💳 Balance: <b>${formatAmount(cur.balance)}</b>\n` +
            `👥 Referrals: <b>${cur.inviteCount}</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `Select an option below:`,
            mainKeyboard
        );
    }

    const newBalance = cur.balance + config.APP_CONFIG.welcomeBonus;
    await updateCacheAndDb(userId, {
        isVerified: true,
        balance: newBalance,
        totalEarned: (cur.totalEarned || 0) + config.APP_CONFIG.welcomeBonus,
        history: [...(cur.history || []), { type: 'Join Bonus', amount: config.APP_CONFIG.welcomeBonus, date: Date.now() }]
    }, true);

    if (cur.referredBy && !cur.referralRewarded) {
        const refUser = await getUser(cur.referredBy);
        if (refUser) {
            await updateCacheAndDb(cur.referredBy, {
                balance: refUser.balance + config.APP_CONFIG.referralBonus,
                totalEarned: (refUser.totalEarned || 0) + config.APP_CONFIG.referralBonus,
                inviteCount: (refUser.inviteCount || 0) + 1,
                history: [...(refUser.history || []), { type: 'Referral Bonus', amount: config.APP_CONFIG.referralBonus, date: Date.now() }]
            }, true);
            
            await updateCacheAndDb(userId, { referralRewarded: true }, true);
            
            bot.telegram.sendMessage(cur.referredBy, `🎉 <b>New Referral!</b>\nYou earned <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b>.`, { parse_mode: 'HTML' }).catch(()=>{});
        }
    }

    await cleanUserMsg(ctx);
    await smartSend(ctx, 
        `👋 Welcome <b>${escapeHtml(ctx.from.first_name)}</b>!\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `✅ Your account is now verified.\n` +
        `💳 Balance: <b>${formatAmount(newBalance)}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Select an option below:`,
        mainKeyboard
    );
}

// ==========================================
// 4. SECURITY MIDDLEWARE (THE SHIELD)
// ==========================================
bot.use(async (ctx, next) => {
    if (!ctx.from || ctx.chat?.type !== 'private') return next();
    
    const id = ctx.from.id.toString();
    const text = ctx.message?.text || '';
    
    if (id === ADMIN_ID || text.startsWith('/start')) return next();

    const user = await getUser(id);
    
    if (!user) {
        return smartSend(ctx, 'Please send /start first.', mainKeyboard);
    }

    // نظام الحظر الجديد
    if (user.isBanned) {
        return smartSend(ctx, `🚫 <b>You are banned from using this bot.</b>\nIf you believe this is a mistake, please contact support.`, mainKeyboard);
    }

    if (!user.isVerified) {
        if (text === '✅ Verify Membership') return next();
        
        // إزالة زر العودة للقائمة، وإجباره على رسالة التحقق
        await cleanUserMsg(ctx);
        const msg = await getVerificationMessage(id, ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, id);
    }

    const menuButtons = ['💰 Balance', '🔗 Referral', '💸 Withdraw', '📜 History', '⚙️ Settings', '🔙 Back to Menu'];
    if (menuButtons.includes(text)) {
        userSessions.delete(id);
    }

    return next();
});

// ==========================================
// 5. START COMMAND & VERIFY ACTION
// ==========================================
bot.start(async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    const referrerId = ctx.startPayload;
    let user = await getUser(userId);

    if (!user) {
        const validReferrer = (referrerId && referrerId !== userId && /^\d+$/.test(referrerId)) ? referrerId : null;

        user = {
            userId, username: ctx.from.username || '', firstName: ctx.from.first_name || 'User',
            balance: 0, totalEarned: 0, inviteCount: 0, withdrawCount: 0,
            referredBy: validReferrer, isVerified: false, walletAddress: null,
            lastWithdrawAt: 0, history: [], createdAt: Date.now(), referralRewarded: false, isBanned: false
        };
        if (db) await db.collection(USERS_COLLECTION).doc(userId).set(user);
        userCache.set(userId, user);
        
        if (db) await db.collection(STATS_COLLECTION).doc('counters').set({ totalUsers: admin.firestore.FieldValue.increment(1) }, { merge: true });
        
        if (ADMIN_ID) {
            bot.telegram.sendMessage(ADMIN_ID, `👤 <b>New User:</b> ${escapeHtml(ctx.from.first_name)} (@${ctx.from.username || 'None'})\nID: <code>${userId}</code>`, { parse_mode: 'HTML' }).catch(()=>{});
        }
    }

    if (user.isBanned) {
        return smartSend(ctx, `🚫 <b>You are banned from using this bot.</b>`, mainKeyboard);
    }

    const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
    
    if (!verifyMsg) {
        await completeVerification(ctx, userId);
        return;
    }

    smartSend(ctx, verifyMsg, verifyKeyboard);
});

bot.hears('✅ Verify Membership', async (ctx) => {
    const userId = ctx.from.id.toString();
    
    if (verifyingUsers.has(userId)) {
        return ctx.reply('⏳ Please wait...');
    }
    verifyingUsers.add(userId);

    await cleanUserMsg(ctx);
    try {
        const missing = await getMissingChannels(userId);
        
        if (missing.length > 0) {
            const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
            smartSend(ctx, `⚠️ You still need to join the missing channels.\n\n${verifyMsg}`, verifyKeyboard);
        } else {
            await completeVerification(ctx, userId);
        }
    } catch (e) {
        console.error('Verify error:', e);
        smartSend(ctx, '⚠️ Error verifying, please try again.', verifyKeyboard);
    } finally {
        verifyingUsers.delete(userId);
    }
});

// ==========================================
// 6. MENU HANDLERS
// ==========================================
bot.hears('💰 Balance', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, 
        `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
        `🆔 ID: <code>${user.userId}</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Balance: <b>${formatAmount(user.balance)}</b>\n` +
        `💵 Total Earned: <b>${formatAmount(user.totalEarned || 0)}</b>\n` +
        `👥 Referrals: <b>${user.inviteCount}</b>`,
        mainKeyboard
    );
});

bot.hears('📜 History', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    const hist = user.history || [];
    
    if (hist.length === 0) return smartSend(ctx, '📭 <b>No transactions found.</b>', mainKeyboard);

    let text = `📜 <b>Transaction History</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
    hist.slice(-5).reverse().forEach(tx => {
        const date = new Date(tx.date).toLocaleDateString('en-GB'); 
        const icon = tx.amount > 0 ? '🟢' : '🔴';
        text += `${icon} ${tx.type}: <b>${formatAmount(tx.amount)}</b> (${date})\n`;
    });
    
    smartSend(ctx, text, mainKeyboard);
});

bot.hears('🔗 Referral', async (ctx) => {
    await cleanUserMsg(ctx);
    const link = `https://t.me/${ctx.botInfo.username}?start=${ctx.from.id}`;
    smartSend(ctx, 
        `🔗 <b>Your Referral Link</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `<code>${link}</code>\n\n` +
        `Earn <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> for each verified user!`,
        backKeyboard
    );
});

bot.hears('⚙️ Settings', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, 
        `⚙️ <b>Settings</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Current Wallet:\n<code>${user.walletAddress || 'Not set'}</code>\n\n` +
        `🔐 Status: ${user.isVerified ? 'Verified ✅' : 'Not Verified ❌'}`,
        settingsKeyboard
    );
});

bot.hears('💾 Save/Change Wallet', async (ctx) => {
    await cleanUserMsg(ctx);
    userSessions.set(ctx.from.id.toString(), { action: 'awaiting_wallet_update' });
    smartSend(ctx, `💳 Please send your new Polygon (POL) wallet address:`, backKeyboard);
});

// ==========================================
// 7. WITHDRAWAL
// ==========================================
bot.hears('💸 Withdraw', async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    
    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
        return smartSend(ctx, `⚠️ <b>Access Denied</b>\nYou must join all channels to withdraw.`, verifyKeyboard);
    }

    const now = Date.now();
    if (now - user.lastWithdrawAt < config.APP_CONFIG.withdrawCooldown) {
        const left = config.APP_CONFIG.withdrawCooldown - (now - user.lastWithdrawAt);
        return smartSend(ctx, `⏰ <b>Cooldown Active</b>\nWait <b>${Math.floor(left/3600000)}h ${Math.floor((left%3600000)/60000)}m</b>`, mainKeyboard);
    }

    if (user.balance < config.APP_CONFIG.minWithdrawAmount) {
        return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nMinimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\nYour Balance: <b>${formatAmount(user.balance)}</b>`, mainKeyboard);
    }

    userSessions.set(userId, { action: 'awaiting_amount' });
    smartSend(ctx, 
        `💸 <b>Withdrawal Request</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Your Balance: <b>${formatAmount(user.balance)}</b>\n` +
        `📉 Minimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\n\n` +
        `✏️ Please enter the <b>amount of POL</b> you want to withdraw:`,
        withdrawKeyboard
    );
});

// ==========================================
// 8. BACK TO MENU
// ==========================================
bot.hears('🔙 Back to Menu', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    
    if (!user.isVerified) {
        const msg = await getVerificationMessage(ctx.from.id.toString(), ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, ctx.from.id.toString());
    }

    smartSend(ctx, 
        `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Balance: <b>${formatAmount(user.balance)}</b>\n` +
        `👥 Referrals: <b>${user.inviteCount}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Select an option below:`,
        mainKeyboard
    );
});

// ==========================================
// 9. ADMIN & BROADCAST
// ==========================================
bot.command('admin', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    adminSessions.set(ctx.from.id.toString(), { waitingPass: true });
    ctx.replyWithHTML(`🔐 <b>Admin Access</b>\nEnter password:`);
});

async function startBroadcast(adminId, messageObj) {
    if (!db) return;
    const usersSnap = await db.collection(USERS_COLLECTION).get();
    const users = usersSnap.docs.map(d => d.id);
    let success = 0;

    adminSessions.set(adminId, { loggedIn: true });
    const statusMsg = await bot.telegram.sendMessage(adminId, `🚀 Broadcasting to ${users.length} users...`);

    for (let i = 0; i < users.length; i += 20) {
        const batch = users.slice(i, i + 20);
        await Promise.all(batch.map(async (uid) => {
            try {
                if (messageObj.photo) {
                    if (messageObj.caption) await bot.telegram.sendPhoto(uid, messageObj.photo, { caption: messageObj.caption, parse_mode: 'HTML' });
                    else await bot.telegram.sendPhoto(uid, messageObj.photo);
                } else {
                    await bot.telegram.sendMessage(uid, messageObj.text, { parse_mode: 'HTML' });
                }
                success++;
            } catch (e) {}
        }));
        if (i % 100 === 0 && i > 0) bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `⏳ Progress: ${i}/${users.length}...`).catch(()=>{});
        await new Promise(r => setTimeout(r, 1000));
    }
    bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `✅ <b>Broadcast Complete!</b>\nSent to ${success} users.`, { parse_mode: 'HTML' });
}

// ==========================================
// 10. TEXT HANDLER (SESSIONS)
// ==========================================
bot.on('text', async (ctx) => {
    const userId = ctx.from.id.toString();
    const text = ctx.message.text;
    const session = userSessions.get(userId);
    const adminSession = adminSessions.get(userId);

    if (text === '🔙 Cancel') {
        await cleanUserMsg(ctx);
        userSessions.delete(userId);
        const user = await getUser(userId);
        return smartSend(ctx, 
            `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
            `💳 Balance: <b>${formatAmount(user.balance)}</b>`,
            mainKeyboard
        );
    }

    if (adminSession?.waitingPass) {
        if (text === ADMIN_PASSWORD) {
            adminSessions.set(userId, { loggedIn: true });
            return ctx.replyWithHTML(`✅ <b>Welcome Admin</b>`, adminKeyboard);
        } else {
            adminSessions.delete(userId);
            return ctx.reply('❌ Wrong password.');
        }
    }

    if (adminSession?.loggedIn) {
        if (text === '🔙 Exit Admin') { adminSessions.delete(userId); return ctx.reply('Exited.', mainKeyboard); }
        if (text === '📢 Broadcast') {
            adminSessions.set(userId, { loggedIn: true, waitingBroadcast: true });
            return ctx.replyWithHTML(`📢 Send your message (Text or Image + Caption):`);
        }
        if (text === '👥 Find User') {
            adminSessions.set(userId, { loggedIn: true, findUser: true });
            return ctx.replyWithHTML(`👤 Send User ID:`);
        }
        if (text === '💵 Add Balance') {
            adminSessions.set(userId, { loggedIn: true, addBalance: true });
            return ctx.replyWithHTML(`💵 Send User ID and Amount (Example: 123456789 0.5):`);
        }
        if (text === '📊 Statistics') {
            if (db) {
                const doc = await db.collection(STATS_COLLECTION).doc('counters').get();
                const count = doc.exists ? doc.data().totalUsers : 0;
                const hotBal = await getHotWalletBalance();
                return ctx.replyWithHTML(`📊 <b>Total Users:</b> ${count}\n💰 <b>Hot Wallet:</b> ${hotBal.toFixed(3)} POL`, adminKeyboard);
            }
        }
    }

    if (adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true });
        if (ctx.message.photo) {
            const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
            startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
        } else {
            startBroadcast(userId, { text });
        }
        return;
    }

    if (adminSession?.findUser) {
        const target = await getUser(text);
        adminSessions.set(userId, { loggedIn: true, findUser: false });
        if (target) {
            const banStatus = target.isBanned ? '🚫 BANNED' : '✅ Active';
            const keyboard = Markup.inlineKeyboard([
                [Markup.button.callback(target.isBanned ? '✅ Unban User' : '🚫 Ban User', `toggle_ban_${target.userId}`)]
            ]);
            return ctx.replyWithHTML(`👤 <b>User Found:</b>\nName: ${target.firstName}\nID: <code>${target.userId}</code>\nBalance: ${formatAmount(target.balance)}\nReferrals: ${target.inviteCount}\nWithdraws: ${target.withdrawCount || 0}\nWallet: <code>${target.walletAddress || 'None'}</code>\nStatus: <b>${banStatus}</b>`, keyboard);
        } else {
            return ctx.reply(`❌ User not found.`, adminKeyboard);
        }
    }

    if (adminSession?.addBalance) {
        const parts = text.split(' ');
        if (parts.length === 2) {
            const targetId = parts[0];
            const amount = parseFloat(parts[1]);
            const target = await getUser(targetId);
            if (target) {
                await updateCacheAndDb(targetId, { balance: target.balance + amount }, true);
                adminSessions.set(userId, { loggedIn: true, addBalance: false });
                
                bot.telegram.sendMessage(targetId, `🎁 <b>Congratulations!</b>\n\nYou received a gift of <b>${amount} POL</b> from the Admin!\nYour new balance: <b>${formatAmount(target.balance + amount)}</b>`, { parse_mode: 'HTML' }).catch(()=>{});
                
                return ctx.reply(`✅ Added ${amount} POL to user ${targetId}. User notified.`, adminKeyboard);
            }
        }
        return ctx.reply('❌ Invalid format. Use: ID Amount', adminKeyboard);
    }

    if (session?.action === 'awaiting_amount') {
        await cleanUserMsg(ctx);
        const amount = parseFloat(text);
        const user = await getUser(userId);

        if (isNaN(amount) || amount < config.APP_CONFIG.minWithdrawAmount) {
            return smartSend(ctx, `❌ <b>Invalid Amount</b>\nMinimum withdrawal is <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>. Please try again.`, withdrawKeyboard);
        }
        if (amount > user.balance) {
            return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nYour balance is <b>${formatAmount(user.balance)}</b>. Please try again.`, withdrawKeyboard);
        }

        userSessions.set(userId, { action: 'awaiting_wallet', amount: amount });
        smartSend(ctx, 
            `✅ Amount set to: <b>${formatAmount(amount)}</b>\n\n` +
            `📤 Now, please send your <b>Polygon (POL)</b> wallet address:\n` +
            `<i>Example: 0x8fB2...2067</i>`,
            withdrawKeyboard
        );
        return;
    }

    if (session?.action === 'awaiting_wallet' || session?.action === 'awaiting_wallet_update') {
        await cleanUserMsg(ctx);
        if (!/^0x[a-fA-F0-9]{40}$/.test(text)) {
            return smartSend(ctx, `❌ <b>Invalid Address</b>\nPlease send a valid Polygon address.`, backKeyboard);
        }
        
        const user = await getUser(userId);
        if (session.action === 'awaiting_wallet_update') {
            await updateCacheAndDb(userId, { walletAddress: text }, true);
            userSessions.delete(userId);
            return smartSend(ctx, `✅ Wallet updated successfully!`, mainKeyboard);
        }

        const amount = session.amount;
        userSessions.delete(userId);

        // === نظام السحوبات الكبيرة (أكثر من 0.5 POL) ===
        if (amount > 0.5) {
            const requestId = Date.now().toString();
            pendingLargeWithdrawals.set(requestId, {
                userId, userName: user.firstName, amount, wallet: text
            });

            if (ADMIN_ID) {
                const adminMsg = `🚨 <b>Large Withdrawal Request</b> 🚨\n` +
                                 `━━━━━━━━━━━━━━━━━━━━\n` +
                                 `👤 User: ${escapeHtml(user.firstName)} (@${user.username || 'None'})\n` +
                                 `🆔 ID: <code>${userId}</code>\n` +
                                 `💵 Amount: <b>${formatAmount(amount)}</b>\n` +
                                 `💳 Wallet: <code>${text}</code>\n` +
                                 `📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${user.withdrawCount || 0}</b>\n` +
                                 `━━━━━━━━━━━━━━━━━━━━\n` +
                                 `Do you approve this payout?`;
                
                const keyboard = Markup.inlineKeyboard([
                    [Markup.button.callback('✅ Approve', `approve_${requestId}`), Markup.button.callback('❌ Reject', `reject_${requestId}`)]
                ]);
                
                bot.telegram.sendMessage(ADMIN_ID, adminMsg, { parse_mode: 'HTML', ...keyboard }).catch(()=>{});
            }

            return smartSend(ctx, `⏳ <b>Pending Approval</b>\n\nYour withdrawal request for <b>${formatAmount(amount)}</b> has been sent to the admin for manual review. Please wait.`, mainKeyboard);
        }

        // === السحب التلقائي (أقل من 0.5 POL) ===
        await smartSend(ctx, `⏳ <b>Processing your withdrawal...</b>\nPlease wait a moment.`, backKeyboard);

        const hotBalance = await getHotWalletBalance();
        if (hotBalance < amount + 0.01) { 
            return smartSend(ctx, `⚠️ <b>System Maintenance</b>\nThe treasury is currently being refilled. Please try again later.`, mainKeyboard);
        }

        const payout = await sendPayout(text, amount);
        
        if (!payout.success) {
            if (ADMIN_ID) bot.telegram.sendMessage(ADMIN_ID, `❌ Payout Failed for ${userId}\nError: ${payout.error}`).catch(()=>{});
            return smartSend(ctx, `❌ <b>Processing Error</b>\nNo funds were deducted. Please try again later.`, mainKeyboard);
        }

        const newCount = (user.withdrawCount || 0) + 1;
        await updateCacheAndDb(userId, { 
            balance: user.balance - amount, 
            lastWithdrawAt: Date.now(), 
            walletAddress: text, 
            withdrawCount: newCount,
            history: [...(user.history || []), { type: 'Withdrawal', amount: -amount, date: Date.now(), txHash: payout.txHash }]
        }, true);

        if (WITHDRAWAL_GROUP_ID) {
            const groupMsg = `🚨 <b>NEW WITHDRAWAL</b> 🚨\n` +
                             `━━━━━━━━━━━━━━━━━━━━\n` +
                             `👤 User: ${escapeHtml(user.firstName)}\n` +
                             `🆔 ID: <code>${userId}</code>\n` +
                             `💵 Amount: <b>${formatAmount(amount)}</b>\n` +
                             `💳 Wallet: <code>${text}</code>\n` +
                             `📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${newCount}</b>\n` +
                             `🔗 <a href="https://polygonscan.com/tx/${payout.txHash}">View on Polygonscan</a>\n` +
                             `✅ Status: Confirmed`;
            bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(()=>{});
        }

        smartSend(ctx, 
            `✅ <b>Withdrawal Successful!</b>\n\n` +
            `💸 Amount: <b>${formatAmount(amount)}</b>\n` +
            `💳 Wallet: <code>${text}</code>\n\n` +
            `🔗 <b>Transaction Hash:</b>\n` +
            `<code>${payout.txHash}</code>\n\n` +
            `<a href="https://polygonscan.com/tx/${payout.txHash}">View on Polygonscan</a>`,
            mainKeyboard
        );
        return;
    }
});

// ==========================================
// 11. ADMIN ACTIONS (BAN / APPROVE / REJECT)
// ==========================================
bot.action(/^toggle_ban_(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return ctx.answerCbQuery('Not authorized').catch(()=>{});
    
    const targetId = ctx.match[1];
    const target = await getUser(targetId);
    
    if (!target) return ctx.answerCbQuery('User not found').catch(()=>{});
    
    const newBanStatus = !target.isBanned;
    await updateCacheAndDb(targetId, { isBanned: newBanStatus }, true);
    
    const banStatusText = newBanStatus ? '🚫 BANNED' : '✅ Active';
    const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback(newBanStatus ? '✅ Unban User' : '🚫 Ban User', `toggle_ban_${targetId}`)]
    ]);
    
    await ctx.editMessageText(`👤 <b>User Found:</b>\nName: ${target.firstName}\nID: <code>${target.userId}</code>\nBalance: ${formatAmount(target.balance)}\nReferrals: ${target.inviteCount}\nWithdraws: ${target.withdrawCount || 0}\nWallet: <code>${target.walletAddress || 'None'}</code>\nStatus: <b>${banStatusText}</b>`, { parse_mode: 'HTML', ...keyboard }).catch(()=>{});
    await ctx.answerCbQuery(newBanStatus ? 'User Banned' : 'User Unbanned').catch(()=>{});
});

bot.action(/^approve_(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return ctx.answerCbQuery('Not authorized').catch(()=>{});
    
    const requestId = ctx.match[1];
    const request = pendingLargeWithdrawals.get(requestId);
    
    if (!request) {
        return ctx.answerCbQuery('❌ Request expired or already processed.').catch(()=>{});
    }
    
    await ctx.answerCbQuery('⏳ Processing...').catch(()=>{});
    await ctx.editMessageText(`⏳ Processing payout for ${request.userName}...`).catch(()=>{});
    
    const hotBalance = await getHotWalletBalance();
    if (hotBalance < request.amount + 0.01) {
        return ctx.editMessageText(`❌ <b>Insufficient Hot Wallet Balance.</b>\nPlease refill the wallet and try again.`, { parse_mode: 'HTML' }).catch(()=>{});
    }
    
    const payout = await sendPayout(request.wallet, request.amount);
    
    if (!payout.success) {
        return ctx.editMessageText(`❌ <b>Payout Failed!</b>\nError: ${payout.error}`, { parse_mode: 'HTML' }).catch(()=>{});
    }
    
    const user = await getUser(request.userId);
    const newCount = (user.withdrawCount || 0) + 1;
    await updateCacheAndDb(request.userId, { 
        balance: user.balance - request.amount, 
        lastWithdrawAt: Date.now(), 
        walletAddress: request.wallet, 
        withdrawCount: newCount,
        history: [...(user.history || []), { type: 'Withdrawal', amount: -request.amount, date: Date.now(), txHash: payout.txHash }]
    }, true);
    
    pendingLargeWithdrawals.delete(requestId);
    
    if (WITHDRAWAL_GROUP_ID) {
        const groupMsg = `🚨 <b>NEW WITHDRAWAL (APPROVED)</b> 🚨\n` +
                         `━━━━━━━━━━━━━━━━━━━━\n` +
                         `👤 User: ${escapeHtml(request.userName)}\n` +
                         `🆔 ID: <code>${request.userId}</code>\n` +
                         `💵 Amount: <b>${formatAmount(request.amount)}</b>\n` +
                         `💳 Wallet: <code>${request.wallet}</code>\n` +
                         `📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${newCount}</b>\n` +
                         `🔗 <a href="https://polygonscan.com/tx/${payout.txHash}">View on Polygonscan</a>\n` +
                         `✅ Status: Confirmed`;
        bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(()=>{});
    }
    
    bot.telegram.sendMessage(request.userId, 
        `✅ <b>Withdrawal Approved!</b>\n\n` +
        `💸 Amount: <b>${formatAmount(request.amount)}</b>\n` +
        `💳 Wallet: <code>${request.wallet}</code>\n\n` +
        `🔗 <b>Transaction Hash:</b>\n<code>${payout.txHash}</code>\n\n` +
        `<a href="https://polygonscan.com/tx/${payout.txHash}">View on Polygonscan</a>`, 
        { parse_mode: 'HTML' }
    ).catch(()=>{});
    
    await ctx.editMessageText(`✅ <b>Approved & Paid!</b>\nUser: ${request.userName}\nAmount: ${formatAmount(request.amount)}\nTx: ${payout.txHash}`, { parse_mode: 'HTML' }).catch(()=>{});
});

bot.action(/^reject_(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return ctx.answerCbQuery('Not authorized').catch(()=>{});
    
    const requestId = ctx.match[1];
    const request = pendingLargeWithdrawals.get(requestId);
    
    if (!request) {
        return ctx.answerCbQuery('❌ Request expired.').catch(()=>{});
    }
    
    pendingLargeWithdrawals.delete(requestId);
    
    bot.telegram.sendMessage(request.userId, `❌ <b>Withdrawal Rejected</b>\n\nYour request for <b>${formatAmount(request.amount)}</b> was rejected by the admin. Your funds remain in your balance.`, { parse_mode: 'HTML' }).catch(()=>{});
    
    await ctx.answerCbQuery('Rejected').catch(()=>{});
    await ctx.editMessageText(`❌ <b>Request Rejected.</b>\nUser: ${request.userName}\nAmount: ${formatAmount(request.amount)}`, { parse_mode: 'HTML' }).catch(()=>{});
});

// Handle Photos for Broadcast
bot.on('photo', async (ctx) => {
    const userId = ctx.from.id.toString();
    const adminSession = adminSessions.get(userId);
    
    if (adminSession?.loggedIn && adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true });
        const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
    }
});

// Catch all errors
bot.catch((err, ctx) => console.error('Bot error:', ctx.updateType, err));

// ==========================================
// 12. SERVER
// ==========================================
app.use(cors());
app.use(express.static(__dirname));

app.get('/', async (req, res) => {
    let totalUsers = 0;
    try {
        if (db) {
            const doc = await db.collection(STATS_COLLECTION).doc('counters').get();
            totalUsers = doc.exists ? doc.data().totalUsers : 0;
        }
    } catch (e) {}

    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>POL Airdrop Bot</title>
            <style>
                body { font-family: 'Segoe UI', sans-serif; background-color: #0f172a; color: #fff; text-align: center; padding: 50px 20px; margin: 0; }
                .card { background: #1e293b; max-width: 500px; margin: auto; padding: 40px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
                h1 { color: #8247e5; margin-bottom: 10px; }
                .status { color: #22c55e; font-weight: bold; font-size: 20px; margin: 20px 0; }
                .counter { font-size: 36px; font-weight: bold; color: #facc15; margin: 10px 0; }
                .btn { display: inline-block; margin-top: 30px; padding: 14px 28px; background-color: #0088cc; color: white; text-decoration: none; border-radius: 8px; font-size: 18px; font-weight: bold; transition: 0.3s; }
                .btn:hover { background-color: #006699; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1>🌐 POL Airdrop</h1>
                <p>Official Polygon Airdrop Bot Dashboard</p>
                <div class="status">🟢 System Status: Online</div>
                <p>Total Registered Users:</p>
                <div class="counter">${totalUsers}</div>
                <a href="https://t.me/PolAutoPayprobot" class="btn">Launch Bot</a>
            </div>
        </body>
        </html>
    `);
});

app.get('/health', (req, res) => res.status(200).send('OK'));

app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
bot.launch().then(() => console.log('🤖 Bot Started'));

process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException', (err) => console.error('Uncaught:', err));
