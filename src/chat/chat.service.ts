import { Injectable } from '@nestjs/common';
import { ChatSessionService } from './services/chat-session.service';
import { ChatContactsService } from './services/chat-contacts.service';
import { ChatRequestsService } from './services/chat-requests.service';
import { ChatDirectService } from './services/chat-direct.service';
import { ChatBlocksService } from './services/chat-blocks.service';

export type { ChatMode } from './services/chat-contacts.service';

/**
 * Facade for chat use cases: every method is delegated to a focused service
 * under `./services/`, so callers keep one entry point and an unchanged API.
 */
@Injectable()
export class ChatService {
  constructor(
    private readonly session: ChatSessionService,
    private readonly contacts: ChatContactsService,
    private readonly requests: ChatRequestsService,
    private readonly directChat: ChatDirectService,
    private readonly blocks: ChatBlocksService
  ) {}

  // ---- ChatSessionService
  getSession(...args: Parameters<ChatSessionService['getSession']>) {
    return this.session.getSession(...args);
  }

  acceptTerms(...args: Parameters<ChatSessionService['acceptTerms']>) {
    return this.session.acceptTerms(...args);
  }

  deleteUserData(...args: Parameters<ChatSessionService['deleteUserData']>) {
    return this.session.deleteUserData(...args);
  }

  // ---- ChatContactsService
  findContacts(...args: Parameters<ChatContactsService['findContacts']>) {
    return this.contacts.findContacts(...args);
  }

  suggestContacts(...args: Parameters<ChatContactsService['suggestContacts']>) {
    return this.contacts.suggestContacts(...args);
  }

  getPublicChatMode(
    ...args: Parameters<ChatContactsService['getPublicChatMode']>
  ) {
    return this.contacts.getPublicChatMode(...args);
  }

  getPublicChatTarget(
    ...args: Parameters<ChatContactsService['getPublicChatTarget']>
  ) {
    return this.contacts.getPublicChatTarget(...args);
  }

  // ---- ChatRequestsService
  getRequests(...args: Parameters<ChatRequestsService['getRequests']>) {
    return this.requests.getRequests(...args);
  }

  createRequest(...args: Parameters<ChatRequestsService['createRequest']>) {
    return this.requests.createRequest(...args);
  }

  acceptRequest(...args: Parameters<ChatRequestsService['acceptRequest']>) {
    return this.requests.acceptRequest(...args);
  }

  declineRequest(...args: Parameters<ChatRequestsService['declineRequest']>) {
    return this.requests.declineRequest(...args);
  }

  cancelRequest(...args: Parameters<ChatRequestsService['cancelRequest']>) {
    return this.requests.cancelRequest(...args);
  }

  // ---- ChatDirectService
  direct(...args: Parameters<ChatDirectService['direct']>) {
    return this.directChat.direct(...args);
  }

  // ---- ChatBlocksService
  block(...args: Parameters<ChatBlocksService['block']>) {
    return this.blocks.block(...args);
  }

  unblock(...args: Parameters<ChatBlocksService['unblock']>) {
    return this.blocks.unblock(...args);
  }
}
