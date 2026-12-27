// Apps Script Web App URL yahan paste karo (SETUP.md dekho)
const API_URL = "https://script.google.com/macros/s/AKfycbyhSBACXLv6FBeaAIb1KI09WdVK7lpujzlFcFspmiUsAfc0XmHGst6K8nYweKaWXbZl/exec";

/* ============================================================
   TURN SERVER — mobile data se mobile data pe call ke liye
   ------------------------------------------------------------
   STUN sirf tab kaam karta hai jab dono taraf ka NAT seedha
   connection banne de. Indian mobile carriers aksar symmetric
   NAT use karte hain, jahan STUN kaafi nahi hota aur call
   connect hi nahi hoti. Us case mein TURN server traffic ko
   relay karta hai.

   Do mein se koi ek bhar do. Dono khaali chhodoge to app sirf
   STUN se chalegi — WiFi pe aksar theek, mobile data pe aksar
   nahi, aur network check screen pe saaf warning dikhayegi.

   TARIKA 1 (aasan) — Metered ka free account, 20 GB/month:
     1. metered.ca pe free signup karo (card nahi lagta)
     2. Dashboard se apna subdomain aur API key copy karo
     3. Neeche TURN_CREDENTIALS_URL mein paste karo
   App har call se pehle fresh credentials khud le legi.
   ============================================================ */
const TURN_CREDENTIALS_URL = "";
// Example:
// const TURN_CREDENTIALS_URL = "https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOUR_API_KEY";

/* TARIKA 2 — apna khud ka TURN server (coturn) ya fixed credentials.
   Ek ya zyada entries daal sakte ho. Port 443 TCP/TLS wali entry
   zaroor rakhna — wo sakht firewall ke peeche bhi nikal jaati hai. */
const TURN_SERVERS = [
  // { urls: "turn:your-turn-host:3478",               username: "user", credential: "pass" },
  // { urls: "turn:your-turn-host:443?transport=tcp",  username: "user", credential: "pass" },
  // { urls: "turns:your-turn-host:443?transport=tcp", username: "user", credential: "pass" }
];
