/**
 * Reply Modal Component
 * Displays AI-generated reply with edit, copy, and insert options
 */
export class ReplyModal {
  private element: HTMLElement;
  private shadowRoot: ShadowRoot;
  private actionCallback?: (action: string, text: string) => void;
  private charLimit?: number;

  constructor() {
    this.element = document.createElement("div");
    this.element.className = "ai-reply-modal-container";

    // Create shadow DOM for style isolation
    this.shadowRoot = this.element.attachShadow({ mode: "open" });

    // Render the modal structure
    this.render();

    // Set up event listeners
    this.setupEventListeners();
  }

  /**
   * Renders the modal HTML structure and styles
   */
  private render(): void {
    this.shadowRoot.innerHTML = `
      <style>
        * {
          box-sizing: border-box;
        }

        .modal-backdrop {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: rgba(0, 0, 0, 0.5);
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 999999;
          animation: fadeIn 0.2s ease;
        }

        @keyframes fadeIn {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }

        .ai-reply-modal {
          background: white;
          border-radius: 12px;
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
          width: 90%;
          max-width: 600px;
          max-height: 80vh;
          display: flex;
          flex-direction: column;
          animation: slideUp 0.3s ease;
        }

        @keyframes slideUp {
          from {
            transform: translateY(20px);
            opacity: 0;
          }
          to {
            transform: translateY(0);
            opacity: 1;
          }
        }

        .modal-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 20px 24px;
          border-bottom: 1px solid #e5e7eb;
        }

        .modal-title {
          margin: 0;
          font-size: 18px;
          font-weight: 600;
          color: #1f2937;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        }

        .close-btn {
          background: none;
          border: none;
          font-size: 28px;
          color: #6b7280;
          cursor: pointer;
          padding: 0;
          width: 32px;
          height: 32px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 6px;
          transition: all 0.2s ease;
        }

        .close-btn:hover {
          background: #f3f4f6;
          color: #1f2937;
        }

        .modal-body {
          padding: 24px;
          flex: 1;
          overflow-y: auto;
        }

        .reply-text {
          width: 100%;
          min-height: 150px;
          padding: 12px;
          border: 2px solid #e5e7eb;
          border-radius: 8px;
          font-size: 14px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          line-height: 1.5;
          resize: vertical;
          transition: border-color 0.2s ease;
        }

        .reply-text:focus {
          outline: none;
          border-color: #667eea;
          box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
        }

        .usage-info {
          margin-top: 12px;
          font-size: 13px;
          color: #6b7280;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          display: flex;
          justify-content: space-between;
          gap: 12px;
        }

        .char-counter {
          font-variant-numeric: tabular-nums;
        }

        .char-counter--over {
          color: #dc2626;
          font-weight: 600;
        }

        .usage-count {
          font-weight: 600;
          color: #667eea;
        }

        .mention-note {
          margin-top: 10px;
          padding: 8px 10px;
          border-radius: 6px;
          background: #eef2ff;
          color: #3730a3;
          font-size: 12px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          line-height: 1.4;
        }

        .mention-note--missing {
          background: #fffbeb;
          color: #92400e;
        }

        .send-note {
          margin-top: 10px;
          padding: 8px 10px;
          border-radius: 6px;
          background: #f0fdf4;
          color: #166534;
          font-size: 12px;
          line-height: 1.4;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        }

        .send-note--warning {
          background: #fffbeb;
          color: #92400e;
        }

        .post-link {
          display: inline-block;
          margin-top: 10px;
          color: #4f46e5;
          font-size: 12px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          text-decoration: none;
        }

        .post-link:hover {
          text-decoration: underline;
        }

        .modal-footer {
          display: flex;
          gap: 12px;
          padding: 20px 24px;
          border-top: 1px solid #e5e7eb;
          justify-content: flex-end;
          flex-wrap: wrap;
        }

        .btn {
          padding: 10px 20px;
          border: none;
          border-radius: 8px;
          font-size: 14px;
          font-weight: 500;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          cursor: pointer;
          transition: all 0.2s ease;
        }

        .btn-secondary {
          background: #f3f4f6;
          color: #374151;
        }

        .btn-secondary:hover {
          background: #e5e7eb;
        }

        .btn-primary {
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
        }

        .btn-primary:hover {
          transform: translateY(-1px);
          box-shadow: 0 4px 12px rgba(102, 126, 234, 0.4);
        }

        .btn:active {
          transform: translateY(0);
        }

        .error-message {
          margin-top: 12px;
          padding: 12px;
          background: #fef2f2;
          border: 1px solid #fecaca;
          border-radius: 6px;
          color: #991b1b;
          font-size: 13px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        }

        .hidden {
          display: none;
        }
      </style>

      <div class="modal-backdrop">
        <div class="ai-reply-modal" role="dialog" aria-labelledby="modal-title" aria-modal="true">
          <div class="modal-header">
            <h3 id="modal-title" class="modal-title">AI Generated Reply</h3>
            <button class="close-btn" aria-label="Close" data-action="close">&times;</button>
          </div>
          <div class="modal-body">
            <textarea class="reply-text" aria-label="Generated reply text" placeholder="Your AI-generated reply will appear here..."></textarea>
            <div class="usage-info">
              <span>Usage: <span class="usage-count">0</span>/<span class="usage-limit">50</span></span>
              <span class="char-counter"><span class="char-count">0</span> chars</span>
            </div>
            <div class="mention-note hidden" aria-live="polite"></div>
            <div class="send-note hidden" aria-live="polite"></div>
            <a class="post-link hidden" target="_blank" rel="noopener noreferrer"></a>
            <div class="error-message hidden"></div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" data-action="regenerate">Regenerate</button>
            <button class="btn btn-secondary" data-action="copy">Copy</button>
            <button class="btn btn-primary" data-action="insert">Insert</button>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Sets up event listeners for modal interactions
   */
  private setupEventListeners(): void {
    // Close button
    const closeBtn = this.shadowRoot.querySelector('[data-action="close"]');
    closeBtn?.addEventListener("click", () => this.requestClose());

    // Backdrop click to close
    const backdrop = this.shadowRoot.querySelector(".modal-backdrop");
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) {
        this.requestClose();
      }
    });

    // Action buttons (copy, insert, approve & send)
    const actionButtons = this.shadowRoot.querySelectorAll("[data-action]");
    actionButtons.forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const action =
          target.getAttribute("data-action") ||
          target.closest?.("[data-action]")?.getAttribute("data-action");
        if (action && action !== "close" && this.actionCallback) {
          const textarea = this.shadowRoot.querySelector(
            ".reply-text"
          ) as HTMLTextAreaElement;
          const text = textarea?.value || "";
          this.actionCallback(action, text);
        }
      });
    });

    // Live character counter
    const textarea = this.shadowRoot.querySelector(".reply-text");
    textarea?.addEventListener("input", () => this.updateCharCounter());

    // Escape key to close
    document.addEventListener("keydown", this.handleKeyDown);
  }

  /**
   * Updates the live character counter (and warns when over a surface limit).
   */
  private updateCharCounter(): void {
    const textarea = this.shadowRoot.querySelector(
      ".reply-text"
    ) as HTMLTextAreaElement | null;
    const counter = this.shadowRoot.querySelector(
      ".char-counter"
    ) as HTMLElement | null;
    const countEl = this.shadowRoot.querySelector(
      ".char-count"
    ) as HTMLElement | null;

    if (!textarea || !counter || !countEl) return;

    const length = textarea.value.length;
    countEl.textContent = length.toString();

    if (this.charLimit && length > this.charLimit) {
      counter.classList.add("char-counter--over");
      counter.title = `LinkedIn allows ${this.charLimit} characters here`;
    } else {
      counter.classList.remove("char-counter--over");
      counter.title = "";
    }
  }

  /**
   * Handles keyboard events
   */
  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      this.requestClose();
    }
  };

  /**
   * Shows the modal with reply text and usage count
   */
  public show(
    reply: string,
    usageCount: number,
    usageLimit: number = 50,
    options: {
      label?: string;
      charLimit?: number;
      /** The @mention that prefixes the reply, when one was added. */
      mention?: string;
      /** Tagging was expected but no recipient could be read from the page. */
      mentionMissing?: boolean;
      /** Link to the underlying post, when the card has one. */
      postUrl?: string;
      /** Short explanation shown above the action buttons. */
      note?: string;
    } = {}
  ): void {
    this.charLimit = options.charLimit;

    // Set reply text
    const textarea = this.shadowRoot.querySelector(
      ".reply-text"
    ) as HTMLTextAreaElement;
    if (textarea) {
      textarea.value = reply;
    }

    // Tell the user whether the recipient was tagged before they insert.
    const mentionNote = this.shadowRoot.querySelector(
      ".mention-note"
    ) as HTMLElement | null;
    if (mentionNote) {
      if (options.mention) {
        mentionNote.textContent = `Tagging ${options.mention}`;
        mentionNote.className = "mention-note";
      } else if (options.mentionMissing) {
        mentionNote.textContent =
          "No recipient could be read from the page, so this text is not tagged. Type @Name at the start of the box above to tag someone.";
        mentionNote.className = "mention-note mention-note--missing";
      } else {
        mentionNote.textContent = "";
        mentionNote.className = "mention-note hidden";
      }
    }

    // The primary action is always Insert. The user reviews the text in the
    // message box and presses LinkedIn's own Send/Post button themselves.
    const insertButton = this.shadowRoot.querySelector(
      '[data-action="insert"]'
    ) as HTMLButtonElement | null;
    if (insertButton) {
      insertButton.textContent = "Insert";
    }

    const sendNote = this.shadowRoot.querySelector(
      ".send-note"
    ) as HTMLElement | null;
    if (sendNote) {
      if (options.note) {
        sendNote.textContent = options.note;
        sendNote.className = /unavailable|error|failed|could not/i.test(
          options.note
        )
          ? "send-note send-note--warning"
          : "send-note";
      } else {
        sendNote.textContent = "";
        sendNote.className = "send-note hidden";
      }
    }

    const postLink = this.shadowRoot.querySelector(
      ".post-link"
    ) as HTMLAnchorElement | null;
    if (postLink) {
      if (options.postUrl) {
        postLink.href = options.postUrl;
        postLink.textContent = "Open their post to leave a comment →";
        postLink.classList.remove("hidden");
      } else {
        postLink.removeAttribute("href");
        postLink.classList.add("hidden");
      }
    }

    // Title reflects the surface (reply, note, draft...)
    const titleEl = this.shadowRoot.querySelector(".modal-title");
    if (titleEl) {
      const base = options.label || "AI Generated Reply";
      titleEl.textContent = `${base} - review & edit`;
    }

    // Set usage count
    const usageCountEl = this.shadowRoot.querySelector(".usage-count");
    if (usageCountEl) {
      usageCountEl.textContent = usageCount.toString();
    }

    // Set usage limit
    const usageLimitEl = this.shadowRoot.querySelector(".usage-limit");
    if (usageLimitEl) {
      usageLimitEl.textContent = usageLimit.toString();
    }

    this.updateCharCounter();

    // Add to DOM
    document.body.appendChild(this.element);

    // Focus textarea after a short delay
    setTimeout(() => {
      textarea?.focus();
      textarea?.select();
    }, 100);
  }

  /**
   * Handles a user-initiated close (X, backdrop, Escape).
   */
  private requestClose(): void {
    this.hide();
  }

  /**
   * Hides and removes the modal
   */
  public hide(): void {
    // Remove keyboard listener
    document.removeEventListener("keydown", this.handleKeyDown);

    // Remove from DOM
    this.element.remove();
  }

  /**
   * Shows an error message in the modal
   */
  public showError(message: string): void {
    const errorEl = this.shadowRoot.querySelector(".error-message");
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
    }
  }

  /**
   * Hides the error message
   */
  public hideError(): void {
    const errorEl = this.shadowRoot.querySelector(".error-message");
    if (errorEl) {
      errorEl.classList.add("hidden");
    }
  }

  /**
   * Toggles a busy state while a new reply is being generated.
   */
  public setLoading(loading: boolean): void {
    const buttons = this.shadowRoot.querySelectorAll<HTMLButtonElement>(".btn");
    buttons.forEach((btn) => {
      btn.disabled = loading;
      if (btn.dataset.action === "regenerate") {
        btn.textContent = loading ? "Generating..." : "Regenerate";
      }
    });
  }

  /**
   * Registers a callback for action buttons (copy, insert)
   */
  public onAction(callback: (action: string, text: string) => void): void {
    this.actionCallback = callback;
  }

  /**
   * Gets the current text in the textarea
   */
  public getText(): string {
    const textarea = this.shadowRoot.querySelector(
      ".reply-text"
    ) as HTMLTextAreaElement;
    return textarea?.value || "";
  }

  /**
   * Sets the text in the textarea
   */
  public setText(text: string): void {
    const textarea = this.shadowRoot.querySelector(
      ".reply-text"
    ) as HTMLTextAreaElement;
    if (textarea) {
      textarea.value = text;
      this.updateCharCounter();
    }
  }
}
