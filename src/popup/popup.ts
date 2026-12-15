/// <reference types="chrome"/>
import { getSettings, saveSettings, getUsage } from "../utils/storage.js";
import { UserSettings } from "../types/index.js";
import { getProvider } from "../utils/providers.js";

console.log("[Popup] Popup page loaded");

// DOM Elements
let currentUsageEl: HTMLElement;
let usageLimitEl: HTMLElement;
let usageProgressBar: HTMLElement;
let toneSelect: HTMLSelectElement;
let openOptionsBtn: HTMLButtonElement;
let providerLabel: HTMLElement;
let pageStatusEl: HTMLElement;

/**
 * Initialize the popup page
 */
async function init(): Promise<void> {
    console.log("[Popup] Initializing...");

    // Get DOM elements
    getDOMElements();

    // Set up event listeners
    setupEventListeners();

    // Load usage statistics
    await loadUsageStats();

    // Load quick settings
    await loadQuickSettings();

    // Confirm the content script is injected on the active LinkedIn tab
    await checkPageStatus();

    console.log("[Popup] Initialization complete");
}

/**
 * Gets references to all DOM elements
 */
function getDOMElements(): void {
    currentUsageEl = document.getElementById("currentUsage") as HTMLElement;
    usageLimitEl = document.getElementById("usageLimit") as HTMLElement;
    usageProgressBar = document.getElementById(
        "usageProgressBar"
    ) as HTMLElement;
    toneSelect = document.getElementById("toneSelect") as HTMLSelectElement;
    openOptionsBtn = document.getElementById("openOptions") as HTMLButtonElement;
    providerLabel = document.getElementById("providerLabel") as HTMLElement;
    pageStatusEl = document.getElementById("pageStatus") as HTMLElement;
}

/**
 * Sets up event listeners
 */
function setupEventListeners(): void {
    // Tone selector change
    toneSelect.addEventListener("change", handleToneChange);

    // Open options button
    openOptionsBtn.addEventListener("click", openOptionsPage);
}

/**
 * Loads and displays usage statistics
 */
async function loadUsageStats(): Promise<void> {
    try {
        const usage = await getUsage();

        // Update current usage
        currentUsageEl.textContent = usage.count.toString();
        usageLimitEl.textContent = usage.limit.toString();

        // Update progress bar
        const percentage = usage.limit > 0 ? (usage.count / usage.limit) * 100 : 0;
        usageProgressBar.style.width = `${Math.min(percentage, 100)}%`;

        console.log(
            `[Popup] Usage stats loaded: ${usage.count}/${usage.limit} (${percentage.toFixed(1)}%)`
        );
    } catch (error) {
        console.error("[Popup] Error loading usage stats:", error);
    }
}

/**
 * Loads quick settings (tone)
 */
async function loadQuickSettings(): Promise<void> {
    try {
        const settings = await getSettings();

        // Set tone selector
        toneSelect.value = settings.tone;

        // Show which model is answering
        const provider = getProvider(settings.provider || "gemini");
        const model = settings.providers?.[settings.provider]?.model || provider.defaultModel;
        providerLabel.textContent = model
          ? `${provider.label} · ${model}`
          : provider.label;

        console.log(`[Popup] Quick settings loaded: tone=${settings.tone}`);
    } catch (error) {
        console.error("[Popup] Error loading quick settings:", error);
    }
}

/**
 * Handles tone selector change
 */
async function handleToneChange(): Promise<void> {
    try {
        const newTone = toneSelect.value as UserSettings["tone"];

        // Get current settings
        const settings = await getSettings();

        // Update tone
        settings.tone = newTone;

        // Save settings
        await saveSettings(settings);

        console.log(`[Popup] Tone changed to: ${newTone}`);
    } catch (error) {
        console.error("[Popup] Error changing tone:", error);
    }
}

/**
 * Verifies the content script is running on the active LinkedIn tab, so a
 * missing trigger can be told apart from a missing host permission.
 */
async function checkPageStatus(): Promise<void> {
    if (!pageStatusEl) return;

    try {
        const tabs = await chrome.tabs.query({
            active: true,
            currentWindow: true,
        });
        const tab = tabs[0];
        const url = tab?.url || "";

        if (url && !/^https:\/\/(?:[a-z0-9-]+\.)?linkedin\.com\//i.test(url)) {
            pageStatusEl.textContent =
                "Open a LinkedIn tab, then reopen this popup to check the page trigger.";
            pageStatusEl.style.color = "#6b7280";
            return;
        }

        if (typeof tab?.id !== "number") {
            pageStatusEl.textContent = "No active tab to check.";
            pageStatusEl.style.color = "#6b7280";
            return;
        }

        chrome.tabs.sendMessage(
            tab.id,
            { type: "PING" },
            (response?: { ok?: boolean; messaging?: boolean }) => {
                if (chrome.runtime.lastError || !response?.ok) {
                    pageStatusEl.textContent =
                        "Content script is not running here. Open Details → Site access → On all sites, then reload LinkedIn.";
                    pageStatusEl.style.color = "#b91c1c";
                    return;
                }

                pageStatusEl.textContent = response.messaging
                    ? "Ready in Messaging. Use the AI Reply button in the chat or the fixed button at bottom-right."
                    : "Ready on this LinkedIn page.";
                pageStatusEl.style.color = "#166534";
            }
        );
    } catch (error) {
        console.warn("[Popup] Could not check the page status:", error);
        pageStatusEl.textContent = "Could not check this tab.";
        pageStatusEl.style.color = "#6b7280";
    }
}

/**
 * Opens the options page
 */
function openOptionsPage(): void {
    if (chrome && chrome.runtime && chrome.runtime.openOptionsPage) {
        chrome.runtime.openOptionsPage();
    }
}

// Initialize when DOM is ready
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
} else {
    init();
}
