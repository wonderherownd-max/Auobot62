module.exports = {
    APP_CONFIG: {
        welcomeBonus: 0,
        referralBonus: 0.01,        // Referral Bonus in POL
        minWithdrawAmount: 0.1,     // Min Withdraw in POL
        maxWithdrawAmount: 1,       // Max Withdraw in POL
        withdrawCooldown: 2 * 60 * 60 * 1000, // 2 Hours
        tokenSymbol: 'POL',
        explorer: 'https://polygonscan.com'
    },

    REQUIRED_CHANNELS: [
        { name: 'Daily Airdrop X', username: '@Daily_AirdropX' },
        { name: 'Airdrop Master VIP', username: '@Airdrop_MasterVIP' }
    ],

    TASKS_CONFIG: {
        visitAd: {
            id: 'visit_ad',
            name: 'Visit Ad',
            url: 'https://uplcm.com/4/12356196',
            reward: 0.01,           // Task Reward in POL
            maxAdsPerCycle: 5, 
            cycleDuration: 4 * 60 * 60 * 1000, // 4 hours
            timerSeconds: 20 
        }
    }
};
