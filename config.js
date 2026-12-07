module.exports = {
    APP_CONFIG: {
        welcomeBonus: 0.01,         // مكافأة الترحيب للمستخدم الجديد (POL)
        referralBonus: 0.02,        // مكافأة الإحالة (POL)
        minWithdrawAmount: 0.1,     // الحد الأدنى للسحب (POL)
        maxWithdrawAmount: 1,       // الحد الأقصى للسحب (POL)
        withdrawCooldown: 2 * 60 * 60 * 1000, // فترة الانتظار بين السحبات (ساعتان)
        tokenSymbol: 'POL',
        explorer: 'https://polygonscan.com',
        tokenPrice: 0.5             // (اختياري) يمكنك تعديله أو حذفه
    },

    REQUIRED_CHANNELS: [
        { name: 'Daily Airdrop X', username: '@Daily_AirdropX' },
        { name: 'Airdrop Master VIP', username: '@Airdrop_MasterVIP' },
        { name: 'Airdrop Proof Channel', username: '@DailyAirdropProof' } // مجموعة السحب أصبحت إجبارية
    ],

    // تم الاحتفاظ بهذا القسم فارغاً لأنك لا تستخدم مهام الإعلانات في هذا البوت
    TASKS_CONFIG: {
        visitAd: {
            id: 'visit_ad',
            name: 'Visit Ad',
            url: 'https://uplcm.com/4/12356196',
            reward: 0.01,           
            maxAdsPerCycle: 5, 
            cycleDuration: 4 * 60 * 60 * 1000, 
            timerSeconds: 20 
        }
    }
};
