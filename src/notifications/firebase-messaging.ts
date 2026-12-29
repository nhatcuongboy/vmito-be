import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  App,
  applicationDefault,
  cert,
  getApps,
  initializeApp,
} from 'firebase-admin/app';
import { getMessaging, Messaging } from 'firebase-admin/messaging';

/**
 * The FCM client shared by every sender, or undefined when this environment
 * has no Firebase credentials (push is then off, nothing else breaks).
 */
export function createPushMessaging(
  config: ConfigService,
  logger: Logger
): Messaging | undefined {
  const app = initializeFirebaseApp(config, logger);
  return app ? getMessaging(app) : undefined;
}

function initializeFirebaseApp(
  config: ConfigService,
  logger: Logger
): App | undefined {
  try {
    const existingApp = getApps().find((app) => app.name === 'vmito-push');
    if (existingApp) return existingApp;

    const serviceAccountJson = config.get<string>(
      'FIREBASE_SERVICE_ACCOUNT_JSON'
    );
    if (serviceAccountJson) {
      const parsed: unknown = JSON.parse(serviceAccountJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must be a JSON object');
      }
      const serviceAccount = parsed as Record<string, unknown>;
      const projectId = serviceAccount.project_id;
      const clientEmail = serviceAccount.client_email;
      const privateKey = serviceAccount.private_key;
      if (
        typeof projectId !== 'string' ||
        typeof clientEmail !== 'string' ||
        typeof privateKey !== 'string'
      ) {
        throw new Error(
          'FIREBASE_SERVICE_ACCOUNT_JSON is missing project_id, client_email or private_key'
        );
      }
      return initializeApp(
        { credential: cert({ projectId, clientEmail, privateKey }) },
        'vmito-push'
      );
    }

    const projectId = config.get<string>('FIREBASE_PROJECT_ID');
    const clientEmail = config.get<string>('FIREBASE_CLIENT_EMAIL');
    const privateKey = config.get<string>('FIREBASE_PRIVATE_KEY');
    if (projectId && clientEmail && privateKey) {
      return initializeApp(
        {
          credential: cert({
            projectId,
            clientEmail,
            privateKey: privateKey.replace(/\\n/g, '\n'),
          }),
        },
        'vmito-push'
      );
    }

    if (config.get<string>('GOOGLE_APPLICATION_CREDENTIALS')) {
      return initializeApp(
        { credential: applicationDefault(), projectId },
        'vmito-push'
      );
    }

    logger.warn(
      'Firebase Admin credentials are not configured; mobile push is disabled'
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Could not initialize Firebase Admin: ${message}`);
  }
  return undefined;
}
