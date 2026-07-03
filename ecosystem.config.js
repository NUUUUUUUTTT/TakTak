module.exports = {
  apps: [{
    name: 'taktak',
    script: 'server/index.js',
    node_args: '--max-old-space-size=256',
    env: {
      NODE_ENV: 'production',
    },
    instances: 1,
    autorestart: true,
    max_memory_restart: '300M',
  }],
};
