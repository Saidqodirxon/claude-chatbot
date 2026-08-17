// Nusxa oling: ecosystem.config.js, qiymatlarni to'ldiring, keyin:
//   pm2 start ecosystem.config.js
module.exports = {
  apps: [
    {
      name: 'taskbot',
      script: 'bot.js',
      cwd: __dirname,
      env: {
        TASKBOT_TOKEN: 'PUT_YOUR_TELEGRAM_BOT_TOKEN_HERE',
        TASKBOT_OWNER_IDS: 'YOUR_TELEGRAM_USER_ID',
        TASKBOT_PASSCODE: 'CHOOSE_A_PASSCODE',
        // TASKBOT_WORKDIR: '/root',
        // TASKBOT_PERMISSION_MODE: 'dontAsk',
      },
      autorestart: true,
      max_restarts: 100,
      restart_delay: 3000,
      min_uptime: '20s',
      exp_backoff_restart_delay: 100,
    },
  ],
};
