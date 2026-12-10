import { randomBytes } from 'node:crypto';

import { isAxiosError } from 'axios';
import pTimeout from 'p-timeout';
import urlJoin from 'url-join';

import axios from './axios-base.ts';
import { config, getMsUntilNextRun } from './common/config/index.ts';
import { ACCOUNT_OAUTH_DEVICE_AUTH, ACCOUNT_OAUTH_TOKEN } from './common/constants.ts';
import { getAccountAuth, setAccountAuth } from './common/device-auths.ts';
import { getLocaltunnelUrl } from './common/localtunnel.ts';
import logger from './common/logger.ts';
import { serverRoute } from './common/server.ts';
// eslint-disable-next-line import-x/no-cycle
import { sendNotification } from './notify.ts';

import type { AxiosRequestConfig } from 'axios';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';

import type { AuthTokenResponse } from './common/device-auths.ts';
import type { NotificationReason } from './notify.ts';

export interface ClientCredentialsTokenResponse {
  access_token: string;
  expires_in: number;
  expires_at: string;
  token_type: string;
  client_id: string;
  internal_client: boolean;
  client_service: string;
}

export interface DeviceAuthResponse {
  deviceId: string;
  accountId: string;
  secret: string;
  userAgent: string;
  created: {
    location: string;
    ipAddress: string;
    dateTime: string;
  };
}

export interface DeviceAuthorizationCodeResponse {
  user_code: string;
  device_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  prompt: string;
  expires_in: number;
  interval: number;
  client_id: string;
}

export interface ClientCredentialsError {
  errorCode: string;
  errorMessage: string;
  messageVars: unknown[];
  numericErrorCode: number;
  originatingService: string;
  intent: string;
  error_description: string;
  error: string;
}

export interface DeviceLoginProps {
  user: string;
}

const timeoutBufferMs = 30 * 1000;

const getUniqueUrl = (): { reqId: string; url: string } => {
  const baseUrl = config.webPortalConfig?.baseUrl ?? 'http://localhost:3000';
  // 128 bits from a CSPRNG: the URL is the only thing guarding the login flow, and the
  // portal may be publicly reachable (e.g. via localtunnel), so it must not be guessable
  const reqId = randomBytes(16).toString('base64url');
  const url = urlJoin(baseUrl, `/${reqId}`);
  return { reqId, url };
};

const pendingRedirects = new Map<string, RequestHandler>();

serverRoute.get('/:reqId', (req, res, next) => {
  const { reqId } = req.params;
  if (reqId) {
    const reqHandler = pendingRedirects.get(reqId);
    if (reqHandler) {
      // One-time use: a second visit must not restart the device authorization flow
      pendingRedirects.delete(reqId);
      reqHandler(req, res, next);
      return;
    }
  }
  logger.warn('No pending redirect found');
  res.status(404).send('Not Found');
});

export class DeviceLogin {
  private user: string;

  private L: Logger;

  constructor(props: DeviceLoginProps) {
    this.user = props.user;
    this.L = logger.child({
      user: this.user,
    });
  }

  public async testServerNotify(): Promise<void> {
    const { reqId, url } = getUniqueUrl();
    const notificationTimeout = getMsUntilNextRun() - timeoutBufferMs;

    logger.trace(
      { notificationTimeout: `in ${(notificationTimeout / (60 * 1000)).toFixed(1)} minutes` },
      'Awaiting test notification response',
    );

    // Wait on a promise to be resolved by the web redirect completing
    await Promise.all([
      pTimeout(
        new Promise((resolve, reject) => {
          pendingRedirects.set(reqId, this.onTestVisit(resolve, reject).bind(this));
        }),
        {
          milliseconds: notificationTimeout,
          message: 'Test notification timed out',
        },
      ),
      this.notify('TEST', url),
    ]);
    pendingRedirects.delete(reqId);
  }

  public async newDeviceAuthLogin(): Promise<AuthTokenResponse> {
    const { reqId, url } = getUniqueUrl();
    const notificationTimeout = getMsUntilNextRun() - timeoutBufferMs;

    logger.trace(
      { notificationTimeout: `in ${(notificationTimeout / (60 * 1000)).toFixed(1)} minutes` },
      'Awaiting login notification response',
    );

    // Wait on a promise to be resolved by the web redirect and login completing
    const [authTokenResponse] = await Promise.all([
      pTimeout(
        new Promise<AuthTokenResponse>((resolve, reject) => {
          pendingRedirects.set(reqId, this.onLoginVisit(resolve, reject).bind(this));
        }),
        {
          milliseconds: notificationTimeout,
          message: 'Device login timed out',
        },
      ),
      this.notify('LOGIN', url),
    ]);
    pendingRedirects.delete(reqId);
    return authTokenResponse;
  }

  private async notify(reason: NotificationReason, inUrl: string): Promise<void> {
    const url = config.webPortalConfig?.localtunnel ? await getLocaltunnelUrl(inUrl) : inUrl;

    this.L.info({ reason, url }, 'Dispatching notification');
    await sendNotification(this.user, reason, url);
  }

  private async startDeviceAuthorization(): Promise<DeviceAuthorizationCodeResponse> {
    const clientCredentialsToken = await this.getClientCredentialsToken();
    return this.getDeviceAuthorizationCode(clientCredentialsToken.access_token);
  }

  private onLoginVisit =
    (
      resolve: (value: AuthTokenResponse) => void,
      reject: (reason?: Error) => void,
    ): RequestHandler =>
    async (_req, res) => {
      try {
        const deviceAuthorizationCodeResponse = await this.startDeviceAuthorization();
        // Redirect user to Epic Games login page
        const verificationUrl = deviceAuthorizationCodeResponse.verification_uri_complete;
        this.L.debug({ verificationUrl }, 'Redirecting request to Epic Login URL');
        res.redirect(verificationUrl);
        // Wait for user to complete Epic Games login
        const deviceCodeResponse = await this.waitForDeviceAuthorization(
          deviceAuthorizationCodeResponse,
        );
        // TODO: check that the user matches, only possible with accountId hash
        this.L.info('Successful login, saving auth token');
        await setAccountAuth(this.user, deviceCodeResponse);
        resolve(deviceCodeResponse);
      } catch (error) {
        if (error instanceof Error) {
          reject(error);
        } else {
          reject(new Error('Unknown error occurred'));
        }
      }
    };

  private onTestVisit =
    (resolve: (value: undefined) => void, reject: (reason?: Error) => void): RequestHandler =>
    (_req, res) => {
      try {
        res.redirect('https://example.com/');
        this.L.info('Successful tested redirect');
        // eslint-disable-next-line unicorn/no-useless-undefined
        resolve(undefined);
      } catch (error) {
        if (error instanceof Error) {
          reject(error);
        } else {
          reject(new Error('Unknown error occurred'));
        }
      }
    };

  public async refreshDeviceAuth(): Promise<AuthTokenResponse | undefined> {
    try {
      const existingAuth = await getAccountAuth(this.user);
      this.L.trace(
        {
          existingAuthRefreshExpiry: existingAuth?.refresh_expires_at,
          existingAuthAccessExpiry: existingAuth?.expires_at,
        },
        'Pre-refresh auth expiry',
      );
      if (!(existingAuth && new Date(existingAuth.refresh_expires_at) > new Date()))
        return undefined;

      const reqConfig: AxiosRequestConfig = {
        method: 'POST',
        url: ACCOUNT_OAUTH_TOKEN,
        data: { grant_type: 'refresh_token', refresh_token: existingAuth.refresh_token },
        auth: {
          username: config.deviceAuthClientId,
          password: config.deviceAuthSecret,
        },
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      };
      this.L.trace({ reqConfig }, 'Refreshing device token');

      const resp = await axios.request<AuthTokenResponse>(reqConfig);
      this.L.debug({ authResp: resp.data }, 'Refresh auth token response');
      await setAccountAuth(this.user, resp.data);
      return resp.data;
    } catch (error) {
      this.L.warn({ err: error }, 'Failed to refresh auth, getting it fresh');
    }
    return undefined;
  }

  private async getClientCredentialsToken(): Promise<ClientCredentialsTokenResponse> {
    const reqConfig: AxiosRequestConfig = {
      method: 'POST',
      url: ACCOUNT_OAUTH_TOKEN,
      data: { grant_type: 'client_credentials' },
      auth: {
        username: config.deviceAuthClientId,
        password: config.deviceAuthSecret,
      },
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    };
    this.L.trace({ reqConfig }, 'Getting client credentials token');
    const resp = await axios.request<ClientCredentialsTokenResponse>(reqConfig);
    return resp.data;
  }

  private async getDeviceAuthorizationCode(
    clientCredentialsToken: string,
  ): Promise<DeviceAuthorizationCodeResponse> {
    const reqConfig: AxiosRequestConfig = {
      method: 'POST',
      url: ACCOUNT_OAUTH_DEVICE_AUTH,
      params: { prompt: 'login' },
      headers: { Authorization: `Bearer ${clientCredentialsToken}` },
    };
    this.L.trace({ reqConfig }, 'Getting device authorization verification URL');
    const resp = await axios.request<DeviceAuthorizationCodeResponse>(reqConfig);
    return resp.data;
  }

  private async waitForDeviceAuthorization(
    deviceCodeResp: DeviceAuthorizationCodeResponse,
    inExpiresAt?: Date,
  ): Promise<AuthTokenResponse> {
    let expiresAt: Date;
    const now = new Date();
    if (inExpiresAt) {
      expiresAt = inExpiresAt;
    } else {
      now.setSeconds(now.getSeconds() + deviceCodeResp.expires_in);
      expiresAt = now;
    }

    if (expiresAt < now) throw new Error('Device code login expired');

    try {
      const reqConfig: AxiosRequestConfig = {
        method: 'POST',
        url: ACCOUNT_OAUTH_TOKEN,
        data: { grant_type: 'device_code', device_code: deviceCodeResp.device_code },
        auth: {
          username: config.deviceAuthClientId,
          password: config.deviceAuthSecret,
        },
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      };
      this.L.trace({ reqConfig }, 'Checking for device code verification');
      const resp = await axios.request<AuthTokenResponse>(reqConfig);
      this.L.debug({ authResp: resp.data }, 'Auth token response');
      return resp.data;
    } catch (error) {
      if (!isAxiosError<ClientCredentialsError>(error)) {
        throw new Error('Unable to get device authorization token');
      }
      if (
        error.response?.data.errorCode !==
        'errors.com.epicgames.account.oauth.authorization_pending'
      ) {
        this.L.error({ err: error, response: error.response?.data });
        throw new Error('Unable to get device authorization token');
      }
      await new Promise((resolve) => {
        setTimeout(resolve, config.deviceAuthPollRateSeconds * 1000);
      });
      return this.waitForDeviceAuthorization(deviceCodeResp, expiresAt);
    }
  }
}
