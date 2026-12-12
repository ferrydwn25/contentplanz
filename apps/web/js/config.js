// ContentPlan — js/config.js
// Fase 3 migrasi (12 Des 2026): SATU tempat konfigurasi frontend untuk
// arsitektur baru (Cloudflare Worker + Supabase). Dimuat PERTAMA sebelum
// core.js. Script klasik (bukan ES module) supaya fungsi global tetap
// bisa dipanggil inline onclick di index.html.
//
// - apiBase: basis API. Default relatif "/api" supaya Worker yang sama
//   menyajikan frontend + API (contentplanz.cv). Untuk staging beda
//   origin, ganti ke URL absolut Worker, mis.
//   "https://contentplanz-api.<subdomain>.workers.dev/api".
// - supabaseUrl: URL proyek Supabase (bukan rahasia).
// - supabasePublishableKey: publishable key proyek Supabase. SENGAJA
//   placeholder kosong di repo; diisi saat staging/cutover. Key ini
//   memang dirancang publik (RLS yang menjaga data), tapi tetap tidak
//   ditanam sebelum waktunya supaya tidak ada yang mengira frontend ini
//   sudah live.
(function (global) {
    global.CONTENTPLANZ_CONFIG = {
        apiBase: '/api',
        supabaseUrl: 'https://yumfgbrdfdmtnpkmtjmo.supabase.co',
        supabasePublishableKey: 'sb_publishable_x8pp9-22eVsQBxL6bkJ7wA_l1tRAgtb'
    };

    /* Gabung apiBase + path endpoint. apiUrl('/publish') -> '/api/publish'
     * dengan default; toleran terhadap garis miring berlebih/kurang. */
    global.apiUrl = function (path) {
        var base = String((global.CONTENTPLANZ_CONFIG || {}).apiBase || '/api').replace(/\/+$/, '');
        var p = String(path || '');
        if (p && p.charAt(0) !== '/') p = '/' + p;
        return base + p;
    };

    /* Boolean dari database: Postgres mengembalikan boolean asli, Sheets
     * dulu mengembalikan string 'TRUE'/'FALSE' (kadang '1'/'0'). Satu
     * helper supaya semua titik perbandingan konsisten. null/undefined/
     * '' -> false. */
    global.isTruthyDb = function (v) {
        if (v === true || v === 1) return true;
        if (typeof v === 'string') {
            var s = v.trim().toUpperCase();
            return s === 'TRUE' || s === '1';
        }
        return false;
    };

    /* Kolom jsonb array (mis. linked_content_ids, ordered_ids) datang
     * sebagai array asli dari Postgres, dulu string JSON dari Sheets.
     * Normalisasi ke array string; nilai rusak/kosong -> []. */
    global.asIdArray = function (v) {
        var arr = v;
        if (typeof v === 'string') {
            if (!v.trim()) return [];
            try { arr = JSON.parse(v); } catch (e) { return []; }
        }
        if (!Array.isArray(arr)) return [];
        return arr.map(function (x) { return String(x); });
    };

    /* Objek JSON dari kolom text/jsonb: string -> parse, objek -> apa
     * adanya, rusak/kosong -> {}. */
    global.asJsonObject = function (v) {
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        if (typeof v === 'string' && v.trim()) {
            try {
                var parsed = JSON.parse(v);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
            } catch (e) { /* JSON rusak -> {} */ }
        }
        return {};
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            CONTENTPLANZ_CONFIG: global.CONTENTPLANZ_CONFIG,
            apiUrl: global.apiUrl,
            isTruthyDb: global.isTruthyDb,
            asIdArray: global.asIdArray,
            asJsonObject: global.asJsonObject
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);
