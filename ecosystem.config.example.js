module.exports = {
  apps: [{
    name: 'str',
    script: 'server-v2.js',
    cwd: '/opt/str',
    env: {
      NODE_ENV: 'production',
      PORT: 3007,
      ADMIN_TOKEN: 'CHANGE_ME',
      JWT_SECRET: 'CHANGE_ME',
      ALLOWED_ORIGINS: 'https://str.remoterepublic.com'
    },
    instances: 1,
    autorestart: true,
    max_memory_restart: '256M'
  }]
};
