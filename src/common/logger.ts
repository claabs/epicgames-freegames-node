import { pino } from 'pino';

import { config } from './config/index.ts';

const logger = pino({
  transport: {
    target: 'pino-pretty',
    options: {
      translateTime: `SYS:standard`,
    },
  },
  formatters: {
    level: (label) => {
      return { level: label };
    },
  },
  level: config.logLevel,
  base: undefined,
  // Keep credentials out of debug/trace logs, which users commonly paste into issues
  redact: {
    paths: [
      'config.notifiers[*].token',
      'config.notifiers[*].key',
      'config.notifiers[*].userKey',
      'config.notifiers[*].webhookUrl',
      'config.notifiers[*].url',
      'config.notifiers[*].urls',
      'config.notifiers[*].auth',
      'config.notifiers[*].headers',
      'config.webPortalConfig.serverOpts',
      'config.deviceAuthSecret',
      'reqConfig.auth',
      'reqConfig.headers.Authorization',
      'reqConfig.data.refresh_token',
      'reqConfig.data.device_code',
      'authResp.access_token',
      'authResp.refresh_token',
      'deviceAuth.access_token',
      'deviceAuth.refresh_token',
      'eg1Cookie.value',
      'requestUrl',
      'verificationUrl',
    ],
    censor: '[REDACTED]',
  },
});

export default logger;
