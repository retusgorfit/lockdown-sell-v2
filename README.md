# Panduan Deployment & Konfigurasi

Berikut adalah konfigurasi build, start command, dan environment variables yang diperlukan untuk menjalankan aplikasi ini.

## Build & Start Commands

* **Custom Build Command:** `npm install`
* **Custom Start Command:** `node server.js`

## Environment Variables

### WAJIB SET ENV

Variabel berikut wajib diatur agar aplikasi dapat berjalan dengan baik:

```env
SOURCE_URL="https://domain.com/bl/list.txt"
CORS_PROXY="https://domain.com/proxy/proxy.php"
# Auto-init (opsional — default MATI)
AUTO_INIT_ENABLED=true
INIT_DELAY_MS=3000
MAX_INIT_RETRIES=1
