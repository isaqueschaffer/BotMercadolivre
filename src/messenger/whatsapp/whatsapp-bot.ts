import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  WASocket,
} from '@whiskeysockets/baileys';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { MessengerProvider, AvailableGroup } from '../messenger.interface';
import { PostableMessage, PostResult } from '../../types/message';
import { handleWhatsAppCommand } from './whatsapp-commands';
import { config } from '../../config';

const AUTH_DIR = path.resolve('./auth/whatsapp');

export class WhatsAppBot implements MessengerProvider {
  readonly platform = 'whatsapp' as const;
  private socket: WASocket | null = null;
  private connected = false;
  private initialized = false;
  private latestQr: string | null = null;
  private manualDisconnect = false;
  private reconnectAttempts = 0;

  // A versão do protocolo embutida no Baileys 6.7.24 (última da linha 6.x) é fixa.
  // Quando o WhatsApp deprecia essa versão, o servidor recusa o handshake (erro 405).
  private async resolveWaVersion(): Promise<[number, number, number] | undefined> {
    try {
      const { version, isLatest } = await fetchLatestWaWebVersion({});
      if (isLatest) return version as [number, number, number];
    } catch (err) {
      console.warn('[WhatsApp] Falha ao obter versão do WhatsApp Web:', err instanceof Error ? err.message : err);
    }
    try {
      const { version } = await fetchLatestBaileysVersion();
      return version as [number, number, number];
    } catch (err) {
      console.warn('[WhatsApp] Falha ao obter versão do Baileys:', err instanceof Error ? err.message : err);
    }
    return undefined;
  }

  hasExistingAuth(): boolean {
    try {
      return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
    } catch {
      return false;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.manualDisconnect = false;

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    const version = await this.resolveWaVersion();
    console.log(`[WhatsApp] Usando versão do protocolo: ${version ? version.join('.') : 'padrão do Baileys'}`);

    this.socket = makeWASocket({
      auth: state,
      printQRInTerminal: true,
      ...(version ? { version } : {}),
    });

    this.socket.ev.on('creds.update', saveCreds);

    this.socket.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.latestQr = qr;
        console.log('[WhatsApp] QR code gerado. Escaneie para conectar.');
      }

      if (connection === 'open') {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.latestQr = null;
        console.log('[WhatsApp] Conectado com sucesso!');
      }

      if (connection === 'close') {
        this.connected = false;
        this.socket = null;
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;

        if (this.manualDisconnect) {
          this.manualDisconnect = false;
          this.initialized = false;
          console.log('[WhatsApp] Desconectado manualmente.');
          return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          this.initialized = false;
          this.clearAuthState();
          console.log('[WhatsApp] Deslogado. Reconecte pelo dashboard.');
        } else {
          // Backoff exponencial (3s → 5min) para não martelar o servidor do WhatsApp
          // (reconexão imediata em loop pode levar a bloqueio do número/IP).
          this.reconnectAttempts++;
          const delay = Math.min(3000 * 2 ** (this.reconnectAttempts - 1), 5 * 60 * 1000);
          console.log(
            `[WhatsApp] Desconectado (código ${statusCode ?? 'desconhecido'}: ${(lastDisconnect?.error as any)?.message ?? 'sem detalhe'}). ` +
            `Tentativa ${this.reconnectAttempts}, reconectando em ${Math.round(delay / 1000)}s...`
          );
          this.initialized = false;
          setTimeout(() => {
            this.initialize().catch((e) => console.error('[WhatsApp] Falha ao reconectar:', e));
          }, delay);
        }
      }
    });

    this.socket.ev.on('messages.upsert', async ({ messages }) => {
      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text;
        if (!text || !text.startsWith('!')) continue;

        const sender = msg.key.remoteJid || '';
        const senderNumber = msg.key.participant || sender.replace('@s.whatsapp.net', '');

        if (!config.whatsapp.adminNumbers.includes(senderNumber.replace('@s.whatsapp.net', ''))) continue;

        const reply = handleWhatsAppCommand(text);
        if (reply && this.socket) {
          await this.socket.sendMessage(sender, { text: reply });
        }
      }
    });
  }

  async sendProductPost(groupId: string, message: PostableMessage): Promise<PostResult> {
    if (!this.socket || !this.connected) {
      return { success: false, error: 'WhatsApp not connected', groupId, platform: 'whatsapp' };
    }

    try {
      const imageBuffer = await this.downloadImage(message.imageUrl);

      const sent = await this.socket.sendMessage(groupId, {
        image: imageBuffer,
        caption: message.caption,
      });

      return {
        success: true,
        messageId: sent?.key.id || undefined,
        groupId,
        platform: 'whatsapp',
      };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`[WhatsApp] Erro ao enviar para ${groupId}:`, errorMsg);

      try {
        const sent = await this.socket!.sendMessage(groupId, { text: message.caption });
        return {
          success: true,
          messageId: sent?.key.id || undefined,
          groupId,
          platform: 'whatsapp',
        };
      } catch (fallbackErr: unknown) {
        const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        return {
          success: false,
          error: fallbackMsg,
          groupId,
          platform: 'whatsapp',
        };
      }
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  getQrCode(): string | null {
    return this.latestQr;
  }

  async getAvailableGroups(): Promise<AvailableGroup[]> {
    if (!this.socket || !this.connected) return [];
    try {
      const groups = await this.socket.groupFetchAllParticipating();
      return Object.values(groups).map(g => ({
        id: g.id,
        name: g.subject,
      }));
    } catch {
      return [];
    }
  }

  async disconnect(fullLogout = false): Promise<void> {
    this.manualDisconnect = true;

    if (this.socket) {
      try {
        if (fullLogout) {
          await this.socket.logout();
        } else {
          this.socket.end(undefined);
        }
      } catch {
        this.socket.end(undefined);
      }
    }

    this.socket = null;
    this.connected = false;
    this.initialized = false;
    this.latestQr = null;
    this.manualDisconnect = false;

    if (fullLogout) {
      this.clearAuthState();
      console.log('[WhatsApp] Desconectado e sessão removida. Pronto para conectar outro número.');
    } else {
      console.log('[WhatsApp] Conexão encerrada (sessão preservada).');
    }
  }

  private clearAuthState(): void {
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    } catch (err) {
      console.error('[WhatsApp] Erro ao limpar sessão salva:', err);
    }
  }

  private async downloadImage(url: string): Promise<Buffer> {
    const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 10000 });
    return Buffer.from(response.data);
  }
}
