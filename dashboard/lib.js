/**
 * Dashboard shared utilities - extracted from inline scripts to reduce duplication
 * and regression risk after deleting dashboard/app.js.
 */

// Derive API base URL - handle empty port, proxies, and protocol
function getApiBaseUrl() {
  const protocol = location.protocol === 'https:' ? 'https:' : 'http:';
  const port = location.port || (protocol === 'https:' ? '443' : '80');
  return `${protocol}//${location.hostname}:${port}/api`;
}

// Format currency for display
function formatCurrency(amount) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(amount);
}

// Format percentage
function formatPercent(value, decimals = 1) {
  return `${(value * 100).toFixed(decimals)}%`;
}

// Timestamp to IST string
function toIST(timestamp) {
  return new Date(timestamp).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
}

// Sanitize HTML to prevent XSS
function sanitizeHTML(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Show toast notification
function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

// Export for use in other scripts
if (typeof window !== 'undefined') {
  window.DashboardUtils = {
    getApiBaseUrl,
    formatCurrency,
    formatPercent,
    toIST,
    sanitizeHTML,
    showToast
  };
}