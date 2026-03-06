/**
 * OpenWebUI Client Plugin
 * Supports Node.js 18+
 * Written in TypeScript
 */

import { io, type Socket } from 'socket.io-client';
import type {
  OpenWebUIConfig,
  ChatCompletionPayload,
  ChatCompletionResponse,
  Model,
  RequestOptions,
  UploadedFile,
  OllamaGeneratePayload,
  OllamaGenerateResponse,
  OllamaEmbedPayload,
  OllamaEmbedResponse,
  OllamaTagsResponse,
  SocketCallbacks,
  SocketEventData,
} from './types.js';

export type {
  OpenWebUIConfig,
  ChatMessage,
  ChatCompletionPayload,
  ChatCompletionResponse,
  Model,
  RequestOptions,
  MessageRole,
  FileReference,
  UploadedFile,
  OllamaGeneratePayload,
  OllamaGenerateResponse,
  OllamaEmbedPayload,
  OllamaEmbedResponse,
  OllamaTagsResponse,
  SocketCallbacks,
  SocketEventData,
  ToolExecuteCallback,
  ChatCompletionEventCallback,
  StatusEventCallback,
} from './types.js';

export class OpenWebUIClient {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly timeout: number;
  private readonly callbacks?: SocketCallbacks;
  private socket?: Socket;
  private sid?: string;

  constructor(config: OpenWebUIConfig) {
    if (!config.url) {
      throw new Error('URL is required');
    }

    if (!config.apiKey) {
      throw new Error('API key is required');
    }

    this.url = config.url.replace(/\/$/, '');
    this.apiKey = config.apiKey;
    this.timeout = config.timeout ?? 30000;
    this.callbacks = config.callbacks;

    if (this.callbacks) {
      this.connectSocket();
    }
  }

  /**
   * Get the current Socket.IO session ID for the `/` namespace.
   * Returns `undefined` when not connected.
   */
  get socketId(): string | undefined {
    return this.sid;
  }

  // ────────────────────────────────────────────────────────────────
  // Socket.IO
  // ────────────────────────────────────────────────────────────────

  /**
   * Establish the Socket.IO connection to Open-WebUI and wire up
   * event handlers that delegate to `this.callbacks`.
   */
  private connectSocket(): void {
    const socket = io(this.url, {
      path: '/ws/socket.io',
      auth: { token: this.apiKey },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    socket.on('connect', () => {
      this.sid = socket.id;
      // Signal our session to the backend (mirrors the Python client)
      socket.emit('user-join', { auth: { token: this.apiKey } });
      this.callbacks?.onConnect?.(this.sid ?? '');
    });

    socket.on('disconnect', () => {
      this.sid = undefined;
      this.callbacks?.onDisconnect?.();
    });

    // The "events" channel carries all tool / chat / status events.
    // When the backend uses sio.call() (for execute:tool), the return
    // value of the listener is sent back as the acknowledgement.
    socket.on('events', async (rawData: SocketEventData, ack?: (result: string) => void): Promise<string | void> => {
      const eventWrapper = rawData?.data;
      if (!eventWrapper) return;

      const eventType = eventWrapper.type ?? '';
      const payload = (eventWrapper.data ?? {}) as Record<string, unknown>;
      const chatId = rawData.chat_id ?? '';

      switch (eventType) {
        case 'execute:tool': {
          const toolName = (payload.name as string) ?? '';
          const toolParams = (payload.params as Record<string, unknown>) ?? {};
          if (this.callbacks?.onToolExecute) {
            const result = await this.callbacks.onToolExecute(toolName, toolParams);
            // Acknowledge the tool result back to the server
            if (typeof ack === 'function') {
              ack(result);
            }
            return result; // also returned for sio.call()-style invocations
          }
          break;
        }
        case 'chat:completion': {
          const content = (payload.content as string) ?? '';
          const done = Boolean(payload.done);
          this.callbacks?.onChatCompletion?.(chatId, content, done);
          break;
        }
        case 'status': {
          const description = (payload.description as string) ?? '';
          this.callbacks?.onStatus?.(chatId, description);
          break;
        }
        default:
          // Ignored event types: source, citation, chat:active, chat:title, etc.
          break;
      }
    });

    this.socket = socket;
  }

  /**
   * Disconnect the Socket.IO connection and clean up resources.
   */
  disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = undefined;
      this.sid = undefined;
    }
  }

  /**
   * Returns a promise that resolves once the Socket.IO connection is
   * established (or immediately if already connected).
   * Rejects if no callbacks were provided (socket not initialised).
   */
  waitForConnection(timeoutMs = 10000): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.sid) {
        resolve(this.sid);
        return;
      }
      if (!this.socket) {
        reject(new Error('Socket.IO not initialised — provide callbacks in config'));
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Socket.IO connection timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      this.socket.once('connect', () => {
        clearTimeout(timer);
        resolve(this.sid ?? this.socket?.id ?? '');
      });
    });
  }

  /**
   * Make a request to the OpenWebUI API
   * @param endpoint - API endpoint
   * @param options - Request options
   * @returns Response data
   */
  private async request<T = unknown>(
    endpoint: string,
    options: RequestOptions = {}
  ): Promise<T> {
    const url = `${this.url}${endpoint}`;
    const method = options.method || 'GET';

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      ...options.headers,
    };

    const fetchOptions: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeout),
    };

    if (options.body && method !== 'GET') {
      fetchOptions.body = JSON.stringify(options.body);
    }

    try {
      const response = await fetch(url, fetchOptions);

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }

      const contentType = response.headers.get('content-type');
      if (contentType && contentType.includes('application/json')) {
        return (await response.json()) as T;
      }

      return (await response.text()) as T;
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          throw new Error(`Request timeout after ${this.timeout}ms`);
        }
        throw error;
      }
      throw new Error('Unknown error occurred');
    }
  }

  /**
   * Get models available in OpenWebUI
   * @returns List of models
   */
  async getModels(): Promise<Model[]> {
    const response = await this.request<Model[] | { data: Model[] }>('/api/models');
    // Handle both array response and object with data property
    if (Array.isArray(response)) {
      return response;
    }
    if (response && typeof response === 'object' && 'data' in response && Array.isArray(response.data)) {
      return response.data;
    }
    throw new Error('Unexpected response format from /api/models');
  }

  /**
   * Create a chat completion
   * @param payload - Chat completion payload
   * @returns Chat completion response
   */
  async createChatCompletion(
    payload: ChatCompletionPayload
  ): Promise<ChatCompletionResponse> {
    // Automatically inject the Socket.IO session ID so the backend
    // routes tool-execution events to this client.
    const body = { ...payload };
    if (this.sid && !body.session_id) {
      body.session_id = this.sid;
    }

    return await this.request<ChatCompletionResponse>(
      '/api/chat/completions',
      {
        method: 'POST',
        body,
      }
    );
  }

  /**
   * Upload a file for RAG (Retrieval Augmented Generation)
   * @param file - File to upload (File object or file path)
   * @returns Uploaded file information
   * @see https://docs.openwebui.com/getting-started/api-endpoints#uploading-files
   */
  async uploadFile(file: File | Blob | { path: string; name?: string }): Promise<UploadedFile> {
    const url = `${this.url}/api/v1/files/`;
    const formData = new FormData();

    if (file instanceof File || file instanceof Blob) {
      formData.append('file', file);
    } else {
      // For Node.js, we'd need to use a different approach
      // This is a placeholder - in a real implementation, you'd use fs to read the file
      throw new Error('File path upload not yet implemented. Please use File or Blob objects.');
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };

    const fetchOptions: RequestInit = {
      method: 'POST',
      headers,
      body: formData,
      signal: AbortSignal.timeout(this.timeout),
    };

    try {
      const response = await fetch(url, fetchOptions);
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }
      return (await response.json()) as UploadedFile;
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          throw new Error(`Request timeout after ${this.timeout}ms`);
        }
        throw error;
      }
      throw new Error('Unknown error occurred');
    }
  }

  /**
   * Add a file to a knowledge collection
   * @param knowledgeId - Knowledge collection ID
   * @param fileId - File ID to add
   * @returns Response
   * @see https://docs.openwebui.com/getting-started/api-endpoints#adding-files-to-knowledge-collections
   */
  async addFileToKnowledge(knowledgeId: string, fileId: string): Promise<{ success: boolean }> {
    return await this.request<{ success: boolean }>(
      `/api/v1/knowledge/${knowledgeId}/file/add`,
      {
        method: 'POST',
        body: { file_id: fileId },
      }
    );
  }

  // ============================================================================
  // Ollama API Proxy Endpoints
  // @see https://docs.openwebui.com/getting-started/api-endpoints#ollama-api-proxy-support
  // ============================================================================

  /**
   * Generate completion using Ollama (streaming supported)
   * @param payload - Ollama generate payload
   * @returns Generate response (or stream if stream=true)
   * @see https://docs.openwebui.com/getting-started/api-endpoints#generate-completion-streaming
   */
  async ollamaGenerate(payload: OllamaGeneratePayload): Promise<OllamaGenerateResponse> {
    return await this.request<OllamaGenerateResponse>('/ollama/api/generate', {
      method: 'POST',
      body: payload,
    });
  }

  /**
   * List available Ollama models
   * @returns List of Ollama models
   * @see https://docs.openwebui.com/getting-started/api-endpoints#list-available-models
   */
  async ollamaListModels(): Promise<OllamaTagsResponse> {
    return await this.request<OllamaTagsResponse>('/ollama/api/tags');
  }

  /**
   * Generate embeddings using Ollama
   * @param payload - Ollama embed payload
   * @returns Embeddings response
   * @see https://docs.openwebui.com/getting-started/api-endpoints#generate-embeddings
   */
  async ollamaEmbed(payload: OllamaEmbedPayload): Promise<OllamaEmbedResponse> {
    return await this.request<OllamaEmbedResponse>('/ollama/api/embed', {
      method: 'POST',
      body: payload,
    });
  }


  /**
   * Execute a custom API call
   * @param endpoint - Custom endpoint
   * @param options - Request options
   * @returns Response
   */
  async customRequest<T = unknown>(
    endpoint: string,
    options: RequestOptions = {}
  ): Promise<T> {
    return await this.request<T>(endpoint, options);
  }
}

export default OpenWebUIClient;
