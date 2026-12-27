// Apps Script Web App URL yahan paste karo (SETUP.md dekho)
const API_URL = "https://script.google.com/macros/s/AKfycbyhSBACXLv6FBeaAIb1KI09WdVK7lpujzlFcFspmiUsAfc0XmHGst6K8nYweKaWXbZl/exec";

/* ============================================================
   TURN SERVER — mobile data se mobile data pe call ke liye
   ------------------------------------------------------------
   STUN sirf tab kaam karta hai jab dono taraf ka NAT seedha
   connection banne de. Indian mobile carriers aksar symmetric
   NAT use karte hain, jahan call connect hi nahi hoti. Tab TURN
   server traffic relay karta hai.

   YAHAN KOI KEY MAT DAALNA. Ye file public GitHub Pages se serve
   hoti hai — jo bhi yahan likhoge wo sabko dikhega aur koi bhi
   tumhara quota kharch kar sakta hai.

   Key Apps Script mein rakhni hai, jahan wo private rehti hai:
     Apps Script kholo > Project Settings > Script Properties
     cfTurnKeyId      = Cloudflare Realtime TURN ka Key ID
     cfTurnApiToken   = uska API token
   App har session mein backend se 2-ghante wali credentials
   khud le legi.

   Cloudflare Realtime TURN: 1,000 GB/month free (Metered se 50x
   zyada). Metered use karna ho to Script Property
   meteredTurnUrl mein uski URL daal dena.
   ============================================================ */

/* Sirf tab bharo jab backend use na kar rahe ho. Yaad rakhna — ye
   public hai, isme koi secret key mat daalna. */
const TURN_CREDENTIALS_URL = "";

/* Apna khud ka TURN server (coturn) ho to yahan daal sakte ho. */
const TURN_SERVERS = [
  // { urls: "turn:your-turn-host:3478",               username: "user", credential: "pass" },
  // { urls: "turns:your-turn-host:443?transport=tcp", username: "user", credential: "pass" }
];
