"use strict";
/* ============================================================
   GUIDE — used by index.html (annotation) and record.html
   1. Next-step bar: reads the page and says the one next thing to do
   2. Short tour the first time a person opens a page
   3. Bell: messages from notices.json + reviewer decisions
   4. New version: loads by itself when the person is not working
   It only reads the app. If anything here fails, the app keeps working.
   ============================================================ */
(function(){
if(!Element.prototype.replaceChildren)Element.prototype.replaceChildren=function(){this.textContent='';this.append.apply(this,arguments)};   // older phones
const REC=/record\.html/i.test(location.pathname)||!!document.getElementById('setupScreen');
const q=s=>document.querySelector(s);
const store={get(k){try{return localStorage.getItem(k)}catch(e){return null}},set(k,v){try{localStorage.setItem(k,v)}catch(e){}}};
const mk=(t,p,...kids)=>{const e=document.createElement(t);Object.assign(e,p||{});e.append(...kids);return e};
const user=()=>{try{return currentUser}catch(e){return null}};

/* ---------- words: English, Hindi, Malayalam, Gujarati, Odia ----------
   Button names stay in English, because that is what the screen shows. */
const LG=['en','hi','ml','gu','or'],LGN={en:'English',hi:'हिंदी',ml:'മലയാളം',gu:'ગુજરાતી',or:'ଓଡ଼ିଆ'};
const W={
 next:['Next step','अगला काम','അടുത്തത്','આગળનું કામ','ପରବର୍ତ୍ତୀ କାମ'],
 show:['Show me','दिखाओ','കാണിക്കൂ','બતાવો','ଦେଖାନ୍ତୁ'],
 open:['Open','खोलो','തുറക്കൂ','ખોલો','ଖୋଲନ୍ତୁ'],
 fine:['It is fine','ठीक है','കുഴപ്പമില്ല','બરાબર છે','ଠିକ୍ ଅଛି'],
 skip:['Skip','छोड़ो','ഒഴിവാക്കൂ','છોડો','ଛାଡ଼ନ୍ତୁ'],
 go:['Next','आगे','അടുത്തത്','આગળ','ଆଗକୁ'],
 back:['Back','पीछे','പിന്നോട്ട്','પાછળ','ପଛକୁ'],
 done:['Start work','काम शुरू करो','ജോലി തുടങ്ങൂ','કામ શરૂ કરો','କାମ ଆରମ୍ଭ କରନ୍ତୁ'],
 ok:['OK, understood','ठीक है, समझ गया','ശരി, മനസ്സിലായി','બરાબર, સમજાયું','ଠିକ୍ ଅଛି, ବୁଝିଲି'],
 again:['▶ Show me how this page works','▶ यह पेज कैसे चलता है, दिखाओ','▶ ഈ പേജ് എങ്ങനെ ഉപയോഗിക്കാം','▶ આ પેજ કેવી રીતે ચાલે છે','▶ ଏହି ପେଜ୍ କିପରି ଚାଲେ'],
 msgs:['Messages','संदेश','സന്ദേശങ്ങൾ','સંદેશા','ବାର୍ତ୍ତା'],
 none:['No messages','कोई संदेश नहीं','സന്ദേശങ്ങളില്ല','કોઈ સંદેશ નથી','କୌଣସି ବାର୍ତ୍ତା ନାହିଁ'],
 newver:['A new version is ready. Your work is saved.','नया वर्ज़न आ गया है। आपका काम सुरक्षित है।','പുതിയ പതിപ്പ് തയ്യാറാണ്. നിങ്ങളുടെ ജോലി സുരക്ഷിതമാണ്.','નવું વર્ઝન આવી ગયું છે. તમારું કામ સુરક્ષિત છે.','ନୂଆ ସଂସ୍କରଣ ଆସିଛି। ଆପଣଙ୍କ କାମ ସୁରକ୍ଷିତ ଅଛି।'],
 update:['Update now','अभी अपडेट करो','ഇപ്പോൾ പുതുക്കൂ','હમણાં અપડેટ કરો','ଏବେ ଅପଡେଟ୍ କରନ୍ତୁ'],
 rework:['"{id}" was sent back by the reviewer. {x}','"{id}" को रिव्यूअर ने वापस भेजा है। {x}','"{id}" റിവ്യൂവർ തിരിച്ചയച്ചു. {x}','"{id}" રિવ્યૂઅરે પાછું મોકલ્યું છે. {x}','"{id}" ରିଭ୍ୟୁଅର ଫେରାଇ ଦେଇଛନ୍ତି। {x}'],
 approved:['"{id}" is approved. Well done!','"{id}" पास हो गया। बहुत बढ़िया!','"{id}" അംഗീകരിച്ചു. നന്നായി!','"{id}" મંજૂર થઈ ગયું. સરસ!','"{id}" ମଞ୍ଜୁର ହୋଇଗଲା। ବହୁତ ଭଲ!'],
 /* next step: lists */
 cont:['Continue "{id}". It is not finished yet.','"{id}" पूरा करो। यह अभी बाकी है।','"{id}" പൂർത്തിയാക്കുക. ഇത് കഴിഞ്ഞിട്ടില്ല.','"{id}" પૂરું કરો. તે હજી બાકી છે.','"{id}" ଶେଷ କରନ୍ତୁ। ଏହା ଏବେ ବାକି ଅଛି।'],
 start:['Press Upload New to start a conversation.','नई बातचीत के लिए Upload New दबाओ।','പുതിയ സംഭാഷണത്തിന് Upload New അമർത്തുക.','નવી વાતચીત માટે Upload New દબાવો.','ନୂଆ କଥାବାର୍ତ୍ତା ପାଇଁ Upload New ଦବାନ୍ତୁ।'],
 rev:['{n} conversations are waiting for your review.','{n} बातचीत आपके रिव्यू का इंतज़ार कर रही हैं।','{n} സംഭാഷണങ്ങൾ റിവ്യൂവിനായി കാത്തിരിക്കുന്നു.','{n} વાતચીત તમારા રિવ્યૂની રાહ જુએ છે.','{n}ଟି କଥାବାର୍ତ୍ତା ରିଭ୍ୟୁ ପାଇଁ ଅପେକ୍ଷା କରୁଛି।'],
 /* upload */
 files:['Choose the two WAV files. You can select both together.','दोनों WAV फ़ाइलें चुनो। दोनों एक साथ चुन सकते हो।','രണ്ട് WAV ഫയലുകളും തിരഞ്ഞെടുക്കുക. രണ്ടും ഒരുമിച്ച് എടുക്കാം.','બંને WAV ફાઇલ પસંદ કરો. બંને એકસાથે પસંદ કરી શકાય.','ଦୁଇଟି WAV ଫାଇଲ୍ ବାଛନ୍ତୁ। ଦୁଇଟି ଏକାଠି ବାଛିପାରିବେ।'],
 file1:['Now choose the Speaker {k} file.','अब Speaker {k} की फ़ाइल चुनो।','ഇനി Speaker {k} ഫയൽ തിരഞ്ഞെടുക്കുക.','હવે Speaker {k} ની ફાઇલ પસંદ કરો.','ଏବେ Speaker {k} ର ଫାଇଲ୍ ବାଛନ୍ତୁ।'],
 leak:['The other person\'s voice is in this file, so it cannot be used. Record again with wired earphones, in separate rooms.','इस फ़ाइल में दूसरे की आवाज़ आ गई है, यह नहीं चलेगी। अलग कमरे में, तार वाले ईयरफ़ोन से दोबारा रिकॉर्ड करो।','ഈ ഫയലിൽ മറ്റേയാളുടെ ശബ്ദമുണ്ട്, ഉപയോഗിക്കാൻ പറ്റില്ല. വെവ്വേറെ മുറികളിൽ വയർ ഇയർഫോൺ വച്ച് വീണ്ടും റെക്കോർഡ് ചെയ്യുക.','આ ફાઇલમાં બીજાનો અવાજ છે, એટલે નહીં ચાલે. અલગ રૂમમાં, વાયરવાળા ઇયરફોનથી ફરી રેકોર્ડ કરો.','ଏହି ଫାଇଲରେ ଅନ୍ୟ ଜଣଙ୍କ ସ୍ୱର ଅଛି, ଏହା ଚଳିବ ନାହିଁ। ଅଲଗା ଘରେ, ତାର ଥିବା ଇୟରଫୋନରେ ପୁଣି ରେକର୍ଡ କରନ୍ତୁ।'],
 bad:['This file cannot be used. Read the red line and choose another file.','यह फ़ाइल नहीं चलेगी। लाल लाइन पढ़ो और दूसरी फ़ाइल चुनो।','ഈ ഫയൽ ഉപയോഗിക്കാൻ പറ്റില്ല. ചുവന്ന വരി വായിച്ച് മറ്റൊരു ഫയൽ എടുക്കുക.','આ ફાઇલ નહીં ચાલે. લાલ લાઇન વાંચો અને બીજી ફાઇલ પસંદ કરો.','ଏହି ଫାଇଲ୍ ଚଳିବ ନାହିଁ। ନାଲି ଧାଡ଼ି ପଢ଼ନ୍ତୁ ଏବଂ ଅନ୍ୟ ଫାଇଲ୍ ବାଛନ୍ତୁ।'],
 fake:['This is a 16-bit recording saved as 24-bit. The client will reject it. Choose the original 24-bit file from the recorder.','यह 16-bit रिकॉर्डिंग है जिसे 24-bit बनाकर सेव किया गया है। क्लाइंट इसे रिजेक्ट करेगा। रिकॉर्डर की असली 24-bit फ़ाइल चुनो।','ഇത് 24-bit ആയി സേവ് ചെയ്ത 16-bit റെക്കോർഡിംഗ് ആണ്. ക്ലയന്റ് ഇത് നിരസിക്കും. റെക്കോർഡറിലെ യഥാർത്ഥ 24-bit ഫയൽ തിരഞ്ഞെടുക്കുക.','આ 16-bit રેકોર્ડિંગ છે જેને 24-bit બનાવીને સેવ કર્યું છે. ક્લાયન્ટ તેને રિજેક્ટ કરશે. રેકોર્ડરની અસલ 24-bit ફાઇલ પસંદ કરો.','ଏହା 16-bit ରେକର୍ଡିଂ, ଯାହାକୁ 24-bit କରି ସେଭ୍ କରାଯାଇଛି। କ୍ଲାଏଣ୍ଟ ଏହାକୁ ରିଜେକ୍ଟ କରିବେ। ରେକର୍ଡରର ଅସଲି 24-bit ଫାଇଲ୍ ବାଛନ୍ତୁ।'],
 fill:['Fill in: {x}','यह भरो: {x}','ഇത് പൂരിപ്പിക്കുക: {x}','આ ભરો: {x}','ଏହା ଭରନ୍ତୁ: {x}'],
 up:['Everything is filled in. Press Upload & Start Annotating.','सब भर गया। Upload & Start Annotating दबाओ।','എല്ലാം പൂരിപ്പിച്ചു. Upload & Start Annotating അമർത്തുക.','બધું ભરાઈ ગયું. Upload & Start Annotating દબાવો.','ସବୁ ଭରାଗଲା। Upload & Start Annotating ଦବାନ୍ତୁ।'],
 wait:['Uploading. Do not close this page.','अपलोड हो रहा है। यह पेज बंद मत करो।','അപ്‌ലോഡ് ചെയ്യുന്നു. ഈ പേജ് അടയ്ക്കരുത്.','અપલોડ થાય છે. આ પેજ બંધ ન કરો.','ଅପଲୋଡ୍ ହେଉଛି। ଏହି ପେଜ୍ ବନ୍ଦ କରନ୍ତୁ ନାହିଁ।'],
 /* annotate */
 audio:['Download the audio with the buttons above, then choose the same files here. Only once on this computer.','ऊपर के बटन से ऑडियो Download करो, फिर वही फ़ाइलें यहाँ चुनो। इस कंप्यूटर पर सिर्फ़ एक बार।','മുകളിലെ ബട്ടൺ വഴി ഓഡിയോ Download ചെയ്ത് ആ ഫയലുകൾ ഇവിടെ തിരഞ്ഞെടുക്കുക. ഈ കമ്പ്യൂട്ടറിൽ ഒരിക്കൽ മാത്രം.','ઉપરના બટનથી ઓડિયો Download કરો, પછી તે જ ફાઇલો અહીં પસંદ કરો. આ કમ્પ્યુટર પર ફક્ત એક વાર.','ଉପର ବଟନରୁ ଅଡିଓ Download କରନ୍ତୁ, ତା\'ପରେ ସେହି ଫାଇଲ୍ ଏଠାରେ ବାଛନ୍ତୁ। ଏହି କମ୍ପ୍ୟୁଟରରେ କେବଳ ଥରେ।'],
 long:['{n} segments are over 40 seconds. Press "Fix long segments". Your text is kept.','{n} सेगमेंट 40 सेकंड से लंबे हैं। "Fix long segments" दबाओ। लिखा हुआ रहेगा।','{n} സെഗ്മെന്റുകൾ 40 സെക്കൻഡിൽ കൂടുതലാണ്. "Fix long segments" അമർത്തുക. എഴുതിയത് പോകില്ല.','{n} સેગમેન્ટ 40 સેકન્ડથી લાંબા છે. "Fix long segments" દબાવો. લખેલું રહેશે.','{n}ଟି ସେଗମେଣ୍ଟ 40 ସେକେଣ୍ଡରୁ ଲମ୍ବା। "Fix long segments" ଦବାନ୍ତୁ। ଲେଖା ରହିବ।'],
 split:['Segment {n}: the text was divided automatically. Listen, correct the first and last words, then tick the box.','Segment {n}: लिखा हुआ अपने आप बँटा है। सुनो, पहले और आख़िरी शब्द ठीक करो, फिर टिक करो।','Segment {n}: എഴുത്ത് തനിയെ വിഭജിച്ചതാണ്. കേട്ട് ആദ്യത്തെയും അവസാനത്തെയും വാക്കുകൾ ശരിയാക്കി ടിക്ക് ചെയ്യുക.','Segment {n}: લખાણ આપોઆપ વહેંચાયું છે. સાંભળો, પહેલા અને છેલ્લા શબ્દો સુધારો, પછી ટિક કરો.','Segment {n}: ଲେଖା ଆପେ ଆପେ ଭାଗ ହୋଇଛି। ଶୁଣନ୍ତୁ, ପ୍ରଥମ ଓ ଶେଷ ଶବ୍ଦ ଠିକ୍ କରନ୍ତୁ, ତା\'ପରେ ଟିକ୍ କରନ୍ତୁ।'],
 write:['Segment {n}: press Play Segment and write exactly what each speaker says. English words also as spoken.','Segment {n}: Play Segment दबाओ और हर Speaker ने जो बोला, वही लिखो। अंग्रेज़ी शब्द भी जैसे बोले वैसे।','Segment {n}: Play Segment അമർത്തി ഓരോ Speaker പറയുന്നത് അതുപോലെ എഴുതുക. ഇംഗ്ലീഷ് വാക്കുകളും പറഞ്ഞതുപോലെ.','Segment {n}: Play Segment દબાવો અને દરેક Speaker જે બોલે તે જ લખો. અંગ્રેજી શબ્દો પણ બોલ્યા તેમ.','Segment {n}: Play Segment ଦବାନ୍ତୁ ଏବଂ ପ୍ରତ୍ୟେକ Speaker ଯାହା କହନ୍ତି ଠିକ୍ ତାହା ଲେଖନ୍ତୁ। ଇଂରାଜୀ ଶବ୍ଦ ମଧ୍ୟ କହିବା ପରି।'],
 emo:['Segment {n}: choose one emotion for Speaker {k}.','Segment {n}: Speaker {k} का एक emotion चुनो।','Segment {n}: Speaker {k}-ന് ഒരു emotion തിരഞ്ഞെടുക്കുക.','Segment {n}: Speaker {k} માટે એક emotion પસંદ કરો.','Segment {n}: Speaker {k} ପାଇଁ ଗୋଟିଏ emotion ବାଛନ୍ତୁ।'],
 tag:['Segment {n}: {x} is not a valid tag. Remove it and use the Sound Tags buttons.','Segment {n}: {x} सही टैग नहीं है। हटाओ और Sound Tags के बटन से लगाओ।','Segment {n}: {x} ശരിയായ ടാഗ് അല്ല. അത് മാറ്റി Sound Tags ബട്ടൺ ഉപയോഗിക്കുക.','Segment {n}: {x} સાચો ટેગ નથી. કાઢો અને Sound Tags ના બટનથી મૂકો.','Segment {n}: {x} ଠିକ୍ ଟ୍ୟାଗ୍ ନୁହେଁ। କାଢ଼ନ୍ତୁ ଏବଂ Sound Tags ବଟନ୍ ବ୍ୟବହାର କରନ୍ତୁ।'],
 cut:['Cut {n} may be inside a word. Press Listen next to it, then tick the box if no word is cut.','Cut {n} शायद शब्द के बीच में है। उसके पास Listen दबाओ, शब्द कटा न हो तो टिक करो।','Cut {n} ഒരു വാക്കിന്റെ നടുവിലാകാം. അടുത്തുള്ള Listen അമർത്തുക, വാക്ക് മുറിഞ്ഞിട്ടില്ലെങ്കിൽ ടിക്ക് ചെയ്യുക.','Cut {n} કદાચ શબ્દની વચ્ચે છે. બાજુનું Listen દબાવો, શબ્દ કપાયો ન હોય તો ટિક કરો.','Cut {n} ବୋଧହୁଏ ଶବ୍ଦ ମଝିରେ ଅଛି। ପାଖରେ Listen ଦବାନ୍ତୁ, ଶବ୍ଦ କଟି ନଥିଲେ ଟିକ୍ କରନ୍ତୁ।'],
 pii:['Segment {n} has a long number. Remove phone numbers and other personal details.','Segment {n} में लंबा नंबर है। फ़ोन नंबर जैसी निजी जानकारी हटाओ।','Segment {n}-ൽ നീണ്ട നമ്പർ ഉണ്ട്. ഫോൺ നമ്പർ പോലുള്ള സ്വകാര്യ വിവരം നീക്കുക.','Segment {n} માં લાંબો નંબર છે. ફોન નંબર જેવી અંગત માહિતી કાઢો.','Segment {n} ରେ ଲମ୍ବା ନମ୍ବର ଅଛି। ଫୋନ୍ ନମ୍ବର ପରି ବ୍ୟକ୍ତିଗତ ତଥ୍ୟ କାଢ଼ନ୍ତୁ।'],
 empty:['Segment {n}: Speaker {k} seems to talk here, but the box is empty. Listen once.','Segment {n}: Speaker {k} यहाँ बोल रहा है ऐसा लगता है, पर बॉक्स खाली है। एक बार सुनो।','Segment {n}: Speaker {k} ഇവിടെ സംസാരിക്കുന്നതായി തോന്നുന്നു, പക്ഷേ ബോക്സ് ശൂന്യമാണ്. ഒന്ന് കേൾക്കുക.','Segment {n}: Speaker {k} અહીં બોલે છે એવું લાગે છે, પણ બોક્સ ખાલી છે. એક વાર સાંભળો.','Segment {n}: Speaker {k} ଏଠାରେ କହୁଥିବା ପରି ଲାଗୁଛି, କିନ୍ତୁ ବକ୍ସ ଖାଲି। ଥରେ ଶୁଣନ୍ତୁ।'],
 quality:['All segments are done. Now read each line of the Quality Checklist and tick what is true.','सारे सेगमेंट हो गए। अब Quality Checklist की हर लाइन पढ़ो और जो सही है उस पर टिक करो।','എല്ലാ സെഗ്മെന്റും കഴിഞ്ഞു. ഇനി Quality Checklist-ലെ ഓരോ വരിയും വായിച്ച് ശരിയായത് ടിക്ക് ചെയ്യുക.','બધા સેગમેન્ટ થઈ ગયા. હવે Quality Checklist ની દરેક લાઇન વાંચો અને સાચી હોય તેના પર ટિક કરો.','ସବୁ ସେଗମେଣ୍ଟ ହୋଇଗଲା। ଏବେ Quality Checklist ର ପ୍ରତି ଧାଡ଼ି ପଢ଼ନ୍ତୁ ଏବଂ ଯାହା ଠିକ୍ ସେଥିରେ ଟିକ୍ କରନ୍ତୁ।'],
 submit:['Everything is complete. Press Submit for Review.','सब पूरा है। Submit for Review दबाओ।','എല്ലാം പൂർത്തിയായി. Submit for Review അമർത്തുക.','બધું પૂરું. Submit for Review દબાવો.','ସବୁ ସମ୍ପୂର୍ଣ୍ଣ। Submit for Review ଦବାନ୍ତୁ।'],
 sent:['Submitted. The reviewer will check it. You can start the next one.','जमा हो गया। रिव्यूअर देखेगा। अब अगला काम शुरू करो।','സമർപ്പിച്ചു. റിവ്യൂവർ പരിശോധിക്കും. അടുത്തത് തുടങ്ങാം.','જમા થઈ ગયું. રિવ્યૂઅર જોશે. હવે આગળનું કામ શરૂ કરો.','ଦାଖଲ ହୋଇଗଲା। ରିଭ୍ୟୁଅର ଦେଖିବେ। ଏବେ ପରବର୍ତ୍ତୀ କାମ ଆରମ୍ଭ କରନ୍ତୁ।'],
 /* tour: first page */
 t_bar:['This bar always tells you the next thing to do. Press the button on it and you go straight there.','यह पट्टी हमेशा बताती है कि आगे क्या करना है। इसका बटन दबाओ, सीधे वहीं पहुँचोगे।','അടുത്തതായി ചെയ്യേണ്ടത് ഈ ബാർ എപ്പോഴും പറയും. ഇതിലെ ബട്ടൺ അമർത്തിയാൽ നേരെ അവിടെ എത്തും.','આ પટ્ટી હંમેશા આગળ શું કરવું તે કહે છે. તેનું બટન દબાવો, સીધા ત્યાં પહોંચશો.','ଏହି ପଟି ସବୁବେଳେ ପରବର୍ତ୍ତୀ କାମ କହେ। ଏହାର ବଟନ୍ ଦବାନ୍ତୁ, ସିଧା ସେଠାରେ ପହଞ୍ଚିବେ।'],
 t_up:['New recording? Upload both files here. Do this once for each conversation.','नई रिकॉर्डिंग है? दोनों फ़ाइलें यहाँ से डालो। हर बातचीत के लिए एक बार।','പുതിയ റെക്കോർഡിംഗ്? രണ്ട് ഫയലും ഇവിടെ അപ്‌ലോഡ് ചെയ്യുക. ഓരോ സംഭാഷണത്തിനും ഒരിക്കൽ.','નવું રેકોર્ડિંગ? બંને ફાઇલ અહીંથી મૂકો. દરેક વાતચીત માટે એક વાર.','ନୂଆ ରେକର୍ଡିଂ? ଦୁଇଟି ଫାଇଲ୍ ଏଠାରୁ ଦିଅନ୍ତୁ। ପ୍ରତି କଥାବାର୍ତ୍ତା ପାଇଁ ଥରେ।'],
 t_work:['All your conversations are here. Press Annotate to continue one.','आपकी सारी बातचीत यहाँ हैं। काम जारी रखने के लिए Annotate दबाओ।','നിങ്ങളുടെ എല്ലാ സംഭാഷണങ്ങളും ഇവിടെയുണ്ട്. തുടരാൻ Annotate അമർത്തുക.','તમારી બધી વાતચીત અહીં છે. ચાલુ રાખવા Annotate દબાવો.','ଆପଣଙ୍କ ସବୁ କଥାବାର୍ତ୍ତା ଏଠାରେ ଅଛି। ଜାରି ରଖିବାକୁ Annotate ଦବାନ୍ତୁ।'],
 t_bell:['Messages come here: new rules, or work the reviewer sent back.','संदेश यहाँ आते हैं: नए नियम, या रिव्यूअर ने जो काम वापस भेजा।','സന്ദേശങ്ങൾ ഇവിടെ വരും: പുതിയ നിയമങ്ങൾ, റിവ്യൂവർ തിരിച്ചയച്ച ജോലി.','સંદેશા અહીં આવે છે: નવા નિયમો, અથવા રિવ્યૂઅરે પાછું મોકલેલું કામ.','ବାର୍ତ୍ତା ଏଠାରେ ଆସେ: ନୂଆ ନିୟମ, କିମ୍ବା ରିଭ୍ୟୁଅର ଫେରାଇଥିବା କାମ।'],
 t_help:['Forgot something? Press here to see this guide again.','कुछ भूल गए? यह गाइड फिर देखने के लिए यहाँ दबाओ।','എന്തെങ്കിലും മറന്നോ? ഈ ഗൈഡ് വീണ്ടും കാണാൻ ഇവിടെ അമർത്തുക.','કંઈ ભૂલી ગયા? આ ગાઇડ ફરી જોવા અહીં દબાવો.','କିଛି ଭୁଲିଗଲେ? ଏହି ଗାଇଡ୍ ପୁଣି ଦେଖିବାକୁ ଏଠାରେ ଦବାନ୍ତୁ।'],
 /* tour: annotate */
 a_seg:['The audio is cut into short segments. Green is finished. Press Play Segment to hear one.','ऑडियो छोटे सेगमेंट में कटा है। हरा मतलब पूरा। सुनने के लिए Play Segment दबाओ।','ഓഡിയോ ചെറിയ സെഗ്മെന്റുകളാക്കിയിട്ടുണ്ട്. പച്ച എന്നാൽ കഴിഞ്ഞു. കേൾക്കാൻ Play Segment അമർത്തുക.','ઓડિયો નાના સેગમેન્ટમાં કાપેલો છે. લીલું એટલે પૂરું. સાંભળવા Play Segment દબાવો.','ଅଡିଓ ଛୋଟ ସେଗମେଣ୍ଟରେ କଟିଛି। ସବୁଜ ମାନେ ଶେଷ। ଶୁଣିବାକୁ Play Segment ଦବାନ୍ତୁ।'],
 a_text:['Write exactly what this speaker says, also "umm", repeats and English words.','यह Speaker जो बोले, वही लिखो। "umm", दोहराव और अंग्रेज़ी शब्द भी।','ഈ Speaker പറയുന്നത് അതുപോലെ എഴുതുക. "umm", ആവർത്തനം, ഇംഗ്ലീഷ് വാക്കുകൾ എല്ലാം.','આ Speaker જે બોલે તે જ લખો. "umm", પુનરાવર્તન અને અંગ્રેજી શબ્દો પણ.','ଏହି Speaker ଯାହା କହନ୍ତି ଠିକ୍ ତାହା ଲେଖନ୍ତୁ। "umm", ଦୋହରାଯାଇଥିବା ଶବ୍ଦ ଓ ଇଂରାଜୀ ଶବ୍ଦ ମଧ୍ୟ।'],
 a_emo:['Choose one emotion for each speaker who talks.','बोलने वाले हर Speaker का एक emotion चुनो।','സംസാരിക്കുന്ന ഓരോ Speaker-നും ഒരു emotion തിരഞ്ഞെടുക്കുക.','બોલનાર દરેક Speaker માટે એક emotion પસંદ કરો.','କହୁଥିବା ପ୍ରତ୍ୟେକ Speaker ପାଇଁ ଗୋଟିଏ emotion ବାଛନ୍ତୁ।'],
 a_tag:['Laugh, cough or noise? Click in the text at that place, then press the tag here.','हँसी, खाँसी या शोर? लिखे हुए में उसी जगह क्लिक करो, फिर यहाँ से टैग दबाओ।','ചിരി, ചുമ, ശബ്ദം? എഴുത്തിൽ ആ സ്ഥലത്ത് ക്ലിക്ക് ചെയ്ത് ഇവിടെ ടാഗ് അമർത്തുക.','હસવું, ખાંસી કે અવાજ? લખાણમાં તે જગ્યાએ ક્લિક કરો, પછી અહીંથી ટેગ દબાવો.','ହସ, କାଶ କିମ୍ବା ଶବ୍ଦ? ଲେଖାରେ ସେହି ଜାଗାରେ କ୍ଲିକ୍ କରନ୍ତୁ, ତା\'ପରେ ଏଠାରୁ ଟ୍ୟାଗ୍ ଦବାନ୍ତୁ।'],
 a_save:['Your work is saved by itself every few minutes. When everything is done, Submit for Review opens.','काम हर कुछ मिनट में अपने आप सेव होता है। सब पूरा होने पर Submit for Review खुल जाएगा।','കുറച്ചു മിനിറ്റ് കൂടുമ്പോൾ തനിയെ സേവ് ആകും. എല്ലാം കഴിയുമ്പോൾ Submit for Review തുറക്കും.','કામ દર થોડી મિનિટે આપોઆપ સેવ થાય છે. બધું પૂરું થાય ત્યારે Submit for Review ખુલશે.','କାମ କିଛି ମିନିଟ୍ ଅନ୍ତରରେ ଆପେ ଆପେ ସେଭ୍ ହୁଏ। ସବୁ ଶେଷ ହେଲେ Submit for Review ଖୋଲିବ।'],
 /* recording app, one line for each screen */
 r_setup:['Fill in your details once. Use a short ID like Rahul_01, not your full real name.','अपनी जानकारी एक बार भरो। पूरा असली नाम नहीं, Rahul_01 जैसा छोटा ID लिखो।','നിങ്ങളുടെ വിവരങ്ങൾ ഒരിക്കൽ പൂരിപ്പിക്കുക. മുഴുവൻ പേരല്ല, Rahul_01 പോലെ ചെറിയ ID എഴുതുക.','તમારી વિગતો એક વાર ભરો. આખું સાચું નામ નહીં, Rahul_01 જેવું ટૂંકું ID લખો.','ଆପଣଙ୍କ ତଥ୍ୟ ଥରେ ଭରନ୍ତୁ। ପୂରା ଅସଲି ନାମ ନୁହେଁ, Rahul_01 ପରି ଛୋଟ ID ଲେଖନ୍ତୁ।'],
 r_home:['One person presses Create Room and sends the code. The other types the code and presses Join. Both wear earphones first.','एक व्यक्ति Create Room दबाकर कोड भेजे। दूसरा व्यक्ति कोड लिखकर Join दबाए। पहले दोनों ईयरफ़ोन लगाओ।','ഒരാൾ Create Room അമർത്തി കോഡ് അയയ്ക്കുക. മറ്റേയാൾ കോഡ് എഴുതി Join അമർത്തുക. ആദ്യം രണ്ടുപേരും ഇയർഫോൺ വയ്ക്കുക.','એક વ્યક્તિ Create Room દબાવી કોડ મોકલે. બીજી વ્યક્તિ કોડ લખીને Join દબાવે. પહેલાં બંને ઇયરફોન પહેરો.','ଜଣେ Create Room ଦବାଇ କୋଡ୍ ପଠାନ୍ତୁ। ଅନ୍ୟ ଜଣେ କୋଡ୍ ଲେଖି Join ଦବାନ୍ତୁ। ପ୍ରଥମେ ଦୁହେଁ ଇୟରଫୋନ୍ ପିନ୍ଧନ୍ତୁ।'],
 r_wait:['Send this code to your partner and wait here. Do not close this page.','यह कोड अपने साथी को भेजो और यहीं रुको। यह पेज बंद मत करो।','ഈ കോഡ് നിങ്ങളുടെ പങ്കാളിക്ക് അയച്ച് ഇവിടെ കാത്തിരിക്കുക. ഈ പേജ് അടയ്ക്കരുത്.','આ કોડ તમારા સાથીને મોકલો અને અહીં રાહ જુઓ. આ પેજ બંધ ન કરો.','ଏହି କୋଡ୍ ଆପଣଙ୍କ ସାଥୀଙ୍କୁ ପଠାନ୍ତୁ ଏବଂ ଏଠାରେ ଅପେକ୍ଷା କରନ୍ତୁ। ଏହି ପେଜ୍ ବନ୍ଦ କରନ୍ତୁ ନାହିଁ।'],
 r_host:['Say hello and check that you both hear each other. Finish the checks below, then press Start Recording.','हेलो बोलकर देखो कि दोनों को आवाज़ आ रही है। नीचे के चेक पूरे करो, फिर Start Recording दबाओ।','ഹലോ പറഞ്ഞ് രണ്ടുപേർക്കും കേൾക്കാമോ എന്ന് നോക്കുക. താഴെയുള്ള പരിശോധനകൾ കഴിഞ്ഞ് Start Recording അമർത്തുക.','હેલો બોલીને જુઓ કે બંનેને અવાજ આવે છે. નીચેની તપાસ પૂરી કરો, પછી Start Recording દબાવો.','ହେଲୋ କହି ଦେଖନ୍ତୁ ଦୁହିଁଙ୍କୁ ଶୁଣାଯାଉଛି କି। ତଳର ଯାଞ୍ଚ ଶେଷ କରନ୍ତୁ, ତା\'ପରେ Start Recording ଦବାନ୍ତୁ।'],
 r_guest:['Say hello and check that you both hear each other. Your partner starts the recording. Keep this page open.','हेलो बोलकर देखो कि दोनों को आवाज़ आ रही है। रिकॉर्डिंग आपका साथी शुरू करेगा। यह पेज खुला रखो।','ഹലോ പറഞ്ഞ് രണ്ടുപേർക്കും കേൾക്കാമോ എന്ന് നോക്കുക. റെക്കോർഡിംഗ് പങ്കാളി തുടങ്ങും. ഈ പേജ് തുറന്നു വയ്ക്കുക.','હેલો બોલીને જુઓ કે બંનેને અવાજ આવે છે. રેકોર્ડિંગ તમારો સાથી શરૂ કરશે. આ પેજ ખુલ્લું રાખો.','ହେଲୋ କହି ଦେଖନ୍ତୁ ଦୁହିଁଙ୍କୁ ଶୁଣାଯାଉଛି କି। ରେକର୍ଡିଂ ଆପଣଙ୍କ ସାଥୀ ଆରମ୍ଭ କରିବେ। ଏହି ପେଜ୍ ଖୋଲା ରଖନ୍ତୁ।'],
 r_rec:['Speak slowly and clearly. Mix in English words. Talk for 3 to 5 minutes. No real names or phone numbers.','धीरे और साफ़ बोलो। अंग्रेज़ी शब्द मिलाओ। 3 से 5 मिनट बात करो। असली नाम या फ़ोन नंबर नहीं।','പതുക്കെ, വ്യക്തമായി സംസാരിക്കുക. ഇംഗ്ലീഷ് വാക്കുകൾ ചേർക്കുക. 3 മുതൽ 5 മിനിറ്റ് വരെ. യഥാർത്ഥ പേരോ ഫോൺ നമ്പറോ പറയരുത്.','ધીમે અને સ્પષ્ટ બોલો. અંગ્રેજી શબ્દો ભેળવો. 3 થી 5 મિનિટ વાત કરો. સાચું નામ કે ફોન નંબર નહીં.','ଧୀରେ ଓ ସ୍ପଷ୍ଟ କୁହନ୍ତୁ। ଇଂରାଜୀ ଶବ୍ଦ ମିଶାନ୍ତୁ। 3 ରୁ 5 ମିନିଟ୍ କଥା ହୁଅନ୍ତୁ। ଅସଲି ନାମ କି ଫୋନ୍ ନମ୍ବର କୁହନ୍ତୁ ନାହିଁ।'],
 r_proc:['Preparing the file. Do not close this page.','फ़ाइल बन रही है। यह पेज बंद मत करो।','ഫയൽ തയ്യാറാക്കുന്നു. ഈ പേജ് അടയ്ക്കരുത്.','ફાઇલ બને છે. આ પેજ બંધ ન કરો.','ଫାଇଲ୍ ପ୍ରସ୍ତୁତ ହେଉଛି। ଏହି ପେଜ୍ ବନ୍ଦ କରନ୍ତୁ ନାହିଁ।'],
 r_qh:['Read the check result. Wait for your partner\'s file, then send both files to the Annotation Platform.','चेक का नतीजा पढ़ो। साथी की फ़ाइल आने दो, फिर दोनों फ़ाइलें Annotation Platform पर भेजो।','പരിശോധനാ ഫലം വായിക്കുക. പങ്കാളിയുടെ ഫയൽ വരുന്നതുവരെ കാത്ത് രണ്ടും Annotation Platform-ലേക്ക് അയയ്ക്കുക.','તપાસનું પરિણામ વાંચો. સાથીની ફાઇલ આવવા દો, પછી બંને ફાઇલ Annotation Platform પર મોકલો.','ଯାଞ୍ଚ ଫଳ ପଢ଼ନ୍ତୁ। ସାଥୀଙ୍କ ଫାଇଲ୍ ଆସିବାକୁ ଦିଅନ୍ତୁ, ତା\'ପରେ ଦୁଇଟି ଫାଇଲ୍ Annotation Platform କୁ ପଠାନ୍ତୁ।'],
 r_qg:['Your file goes to your partner. Do not close this page until it says it has been sent.','आपकी फ़ाइल साथी के पास जा रही है। जब तक "भेज दी" न दिखे, यह पेज बंद मत करो।','നിങ്ങളുടെ ഫയൽ പങ്കാളിക്ക് പോകുന്നു. അയച്ചു എന്ന് കാണിക്കുന്നതുവരെ ഈ പേജ് അടയ്ക്കരുത്.','તમારી ફાઇલ સાથી પાસે જાય છે. મોકલાઈ ગઈ એવું ન દેખાય ત્યાં સુધી આ પેજ બંધ ન કરો.','ଆପଣଙ୍କ ଫାଇଲ୍ ସାଥୀଙ୍କ ପାଖକୁ ଯାଉଛି। ପଠାଗଲା ବୋଲି ନ ଦେଖାଇବା ଯାଏ ଏହି ପେଜ୍ ବନ୍ଦ କରନ୍ତୁ ନାହିଁ।']
};
function lang(){
  const s=store.get('vc_glang');if(LG.includes(s))return s;
  let c=store.get('vc_language')||'';
  if(!REC){try{c=LANGS[userLanguage]||''}catch(e){}}
  return LG.includes(c)?c:'en'}
const t=(k,p)=>{const L=W[k];if(!L)return k;return(L[LG.indexOf(lang())]||L[0]).replace(/\{(\w+)\}/g,(m,x)=>p&&p[x]!==undefined?p[x]:'')};
const pickText=v=>typeof v==='string'?v:v?(v[lang()]||v.en||Object.values(v)[0]||''):'';
function langSelect(){const s=mk('select',{className:'g-lang',title:'Language of this guide'},...LG.map(l=>mk('option',{value:l,textContent:LGN[l]})));
  s.setAttribute('aria-label','Language of this guide');s.value=lang();
  s.onchange=()=>{store.set('vc_glang',s.value);bar.key='';paintBar();if(tour.on)drawStep();if(REC)recTick(true)};return s}

/* ---------- looks ---------- */
const css=`
#gBar{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:55;display:none;align-items:center;gap:10px;width:min(760px,calc(100vw - 148px));box-sizing:border-box;background:#1e3a8a;color:#fff;border-radius:12px;padding:10px 12px;box-shadow:0 8px 26px rgba(15,23,42,.35);font:14px/1.45 system-ui,sans-serif}
#gBar .g-main{flex:1;min-width:0}#gBar .g-top{display:block;font-size:11px;opacity:.8}
#gBar button.g-go{background:#fff;color:#1e3a8a;border:0;border-radius:8px;padding:8px 14px;font:600 13px inherit;cursor:pointer;white-space:nowrap}
#gBar button.g-alt{background:none;color:#fff;border:1px solid rgba(255,255,255,.5);border-radius:8px;padding:7px 10px;font:13px inherit;cursor:pointer;white-space:nowrap}
#gBar .g-min{background:none;border:0;color:#fff;font-size:18px;line-height:1;cursor:pointer;padding:6px}
.g-lang{width:auto!important;min-height:0!important;flex:0 0 auto;font-size:12px!important;padding:4px 6px!important;border-radius:6px;border:1px solid #cbd5e1;background:#fff;color:#0f172a}
#gBar .g-pct{height:4px;border-radius:2px;background:rgba(255,255,255,.25);margin-top:6px;overflow:hidden}#gBar .g-pct i{display:block;height:100%;background:#34d399}
#gBar.small{width:auto;padding:0;background:none;box-shadow:none}#gBar.small>*:not(.g-pill){display:none}.g-pill{display:none}
#gBar.small .g-pill{display:block;background:#1e3a8a;color:#fff;border:0;border-radius:20px;padding:9px 16px;font:600 13px system-ui;cursor:pointer;box-shadow:0 4px 14px rgba(15,23,42,.3)}
body.g-on .content{padding-bottom:120px}body.g-on #toast{bottom:96px}
.g-hit{outline:3px solid #f59e0b!important;outline-offset:3px;border-radius:8px}
#gShade{position:fixed;top:0;right:0;bottom:0;left:0;z-index:9990}#gHole{position:fixed;border-radius:10px;box-shadow:0 0 0 200vmax rgba(15,23,42,.6);outline:3px solid #60a5fa;pointer-events:none;transition:.2s}
.g-card{position:fixed;box-sizing:border-box;width:min(380px,calc(100vw - 24px));background:#fff;color:#0f172a;border-radius:12px;padding:16px;box-shadow:0 12px 40px rgba(0,0,0,.35);font:15px/1.5 system-ui,sans-serif}
.g-card .g-row{display:flex;gap:8px;align-items:center;margin-top:14px}.g-card .g-row .sp{flex:1}
.g-card button{font:600 14px system-ui;border-radius:8px;padding:9px 14px;cursor:pointer;border:1px solid #cbd5e1;background:#fff;color:#0f172a}.g-card button.p{background:#2563eb;border-color:#2563eb;color:#fff}
.g-card .g-n{font-size:12px;color:#475569}
#gModal{position:fixed;top:0;right:0;bottom:0;left:0;z-index:9995;background:rgba(15,23,42,.6);display:flex;align-items:center;justify-content:center;padding:12px}
#gModal .g-card{position:static;width:min(480px,100%);max-height:calc(100vh - 24px);overflow:auto}#gModal h3{margin:0 0 10px;font-size:18px;color:#0f172a}#gModal p{margin:0;white-space:pre-line}
#gList{position:fixed;z-index:70;top:54px;right:12px;width:min(380px,calc(100vw - 24px));max-height:70vh;overflow:auto;box-sizing:border-box;background:#fff;color:#0f172a;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 12px 36px rgba(0,0,0,.25);padding:12px;font:14px/1.45 system-ui,sans-serif}
#gList h3{margin:0 0 6px;font-size:14px;color:#0f172a}.g-item{border-top:1px solid #e2e8f0;padding:10px 2px}.g-item b{display:block}.g-item p{margin:2px 0 0;white-space:pre-line}.g-item.new{background:#eff6ff;margin:0 -12px;padding:10px 14px}
.g-item button{margin-top:6px;font:600 13px system-ui;border:0;border-radius:6px;background:#2563eb;color:#fff;padding:6px 12px;cursor:pointer}
#bell b{position:absolute;top:-6px;right:-6px;min-width:16px;height:16px;border-radius:8px;background:#dc2626;color:#fff;font:700 10px/16px system-ui;padding:0 3px;box-sizing:border-box}
#gRec{display:flex;gap:10px;align-items:center;max-width:560px;margin:0 auto 14px;box-sizing:border-box;background:rgba(37,99,235,.18);border:1px solid rgba(96,165,250,.55);color:#e0ecff;border-radius:12px;padding:11px 14px;font:14px/1.5 system-ui,sans-serif;position:relative;z-index:1}
#gRec span{flex:1}
@media(max-width:600px){#gBar{left:8px;right:58px;bottom:8px;width:auto;transform:none;flex-wrap:wrap;gap:8px;padding:9px 10px;font-size:13px}#gBar.small{right:auto}#gBar .g-main{flex:1 1 100%;order:-1}#gBar .g-min{margin-left:auto}body.g-on .content{padding-bottom:170px}body.g-on #toast{bottom:140px}#userName{max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
@media print{#gBar,#gList,#gModal,#gShade{display:none!important}}`;
document.head.append(mk('style',{textContent:css}));

/* ---------- go to a thing and mark it ---------- */
function hit(e,focus){if(!e)return;e.scrollIntoView({behavior:'smooth',block:'center'});
  document.querySelectorAll('.g-hit').forEach(x=>x.classList.remove('g-hit'));e.classList.add('g-hit');setTimeout(()=>e.classList.remove('g-hit'),3500);
  if(focus&&e.focus)e.focus({preventScroll:true})}
const pageNow=()=>{const p=[...document.querySelectorAll('.page')].find(x=>x.style.display!=='none');return p?p.id.slice(3):''};
const mine=()=>{const u=user();if(!u)return[];const m=new Map();
  for(const k in pageData)for(const c of pageData[k].r.conversations||[])if(c.annotatorId===u.userId&&(!userLanguage||c.language===userLanguage))m.set(c.convId,c);return[...m.values()]};
const waiting=()=>{const m=new Set();for(const k in pageData)for(const c of pageData[k].r.conversations||[])if(['Submitted','Under Review'].includes(c.status))m.add(c.convId);return m.size};

/* ---------- 1. what is the next step? ---------- */
const passed=new Set();   // "it is fine" answers for this visit
function nextStep(){
  const u=user(),pg=pageNow();if(!u)return null;
  if(pg==='dashboard'||pg==='conversations'){
    if(u.role!=='annotator'){const n=waiting();return n?{k:'rev',p:{n},b:pg==='dashboard'?'open':'',f:()=>navTo('conversations')}:null}
    const L=mine(),rw=L.find(c=>c.status==='Rework');
    if(rw)return{k:'rework',p:{id:rw.convId,x:rw.qcComments||''},b:'open',f:()=>openAnnotation(rw.convId)};
    let last=null;try{last=sessionStorage.getItem('aap_lastConv')}catch(e){}
    const todo=L.filter(c=>['In Progress','Uploaded'].includes(c.status)),c=todo.find(x=>x.convId===last)||todo.filter(x=>x.status==='In Progress').pop()||todo.pop();
    if(c)return{k:'cont',p:{id:c.convId},b:'open',f:()=>openAnnotation(c.convId)};
    if(!Object.keys(pageData).some(k=>pageData[k].r.conversations))return null;   // list not here yet
    return{k:'start',b:'open',f:()=>navTo('upload')}}
  if(pg==='upload'){
    if(busyJob&&!autoRun)return{k:'wait'};
    if([0,1].some(k=>spk[k]&&spk[k].depth&&!spk[k].depth.ok&&!spk[k].depth.ours))return{k:'fake',b:'show',f:()=>hit(q('#report'))};
    if(q('#bleedRep .bad'))return{k:'leak',b:'show',f:()=>hit(q('#bleedRep'))};
    if([0,1].some(k=>!spk[k]&&q('#rep'+k+' .bad')))return{k:'bad',b:'show',f:()=>hit(q('#report'))};
    if(!spk[0]&&!spk[1])return{k:soloMode?'file1':'files',p:{k:1},b:'show',f:()=>hit(q('#f0'))};
    if(!spk[0]||!spk[1]){const k=spk[0]?1:0;return{k:'file1',p:{k:k+1},b:'show',f:()=>hit(q('#f'+k))}}
    const m=missingDetails();if(m.length)return{k:'fill',p:{x:m[0].name},b:'show',f:()=>showField(m[0])};
    if(q('#emptyRep'))return{k:'empty',txt:issueText('empty_p',q('#emptyRep').issue.p)+' '+issueText('empty_f'),b:'show',f:()=>hit(q('#emptyRep'))};
    return{k:'up',b:'show',f:()=>hit(q('#uploadDriveBtn'),1)}}
  if(pg==='annotate')return annotateStep();
  return null}
function annotateStep(){
  if(!currentConvId)return null;
  if(LOCKED.includes(meta.conv.status)){const more=mine().some(c=>['Rework','In Progress','Uploaded'].includes(c.status));
    return{k:'sent',b:'open',f:()=>navTo(more?'conversations':'upload')}}
  if(!spk[0]||!spk[1]||!segs.length)return q('#af0')&&!q('#cacheMsg')?{k:'audio',b:'show',f:()=>hit(q('#dl0')||q('#af0'))}:null;
  const okN=segs.filter((s,i)=>len(i)<rules.maxSeg&&!segErrors(i).length).length,pct=okN/segs.length;
  const out=o=>({...o,pct,count:okN+'/'+segs.length});
  const longs=segs.filter((s,i)=>len(i)>=rules.maxSeg).length;
  if(longs)return out({k:'long',p:{n:longs},b:'show',f:()=>hit(q('#fixLongBtn')||q('#longBar'))});
  /* finish the open segment first, then the others from the start */
  for(const i of [cur,...segs.keys()].filter((x,n,a)=>a.indexOf(x)===n)){
    const s=segs[i],n=i+1,at=(sel,focus)=>()=>{if(cur!==i)goSeg(i);setTimeout(()=>hit(typeof sel==='function'?sel():q(sel),focus),60)};
    const box=k=>()=>document.querySelectorAll('#editors textarea.transcript')[k];
    const txt=[0,1].map(k=>(s.spk[k].text||'').trim());
    if(!txt[0]&&!txt[1])return out({k:'write',p:{n},b:'show',f:at(box(0),1)});
    for(const k of [0,1]){if(!txt[k])continue;
      const bt=(txt[k].match(/\[[^\]]*\]/g)||[]).find(x=>![...PTAGS,...ATAGS].includes(x.slice(1,-1)));
      if(bt)return out({k:'tag',p:{n,x:bt},b:'show',f:at(box(k),1)});
      if(!s.spk[k].emo)return out({k:'emo',p:{n,k:k+1},b:'show',f:at(()=>document.querySelectorAll('#editors .chips')[k])});
      if(/\d{6,}/.test(txt[k]))return out({k:'pii',p:{n},b:'show',f:at(box(k),1)})}
    if(s.split)return out({k:'split',p:{n},b:'show',f:at(()=>q('#splitOk')&&q('#splitOk').closest('.card'))});
    /* a hint, not a rule: this speaker talks for a while but nothing is written */
    if(!soloMode)for(const k of [0,1]){if(txt[k]||passed.has(currentConvId+n+k))continue;
      let v=0;for(let f=Math.floor(s.start/FR);f<Math.floor(end(i)/FR);f++)v+=voiced[k][f]||0;
      if(v*FR>2.5)return out({k:'empty',p:{n,k:k+1},b:'show',f:at(box(k),1),alt:()=>passed.add(currentConvId+n+k)})}}
  const c=segs.findIndex((s,i)=>i&&inSpeech(i)&&!s.checked);
  if(c>0)return out({k:'cut',p:{n:c},b:'show',f:()=>hit(document.querySelectorAll('#cutList .cut-row')[c-1])});
  const m=missingDetails();if(m.length)return out({k:'fill',p:{x:m[0].name},b:'show',f:()=>{renderFix();hit(q('#fixDetails'))}});
  if(Object.values(meta.ok).filter(Boolean).length<6)return out({k:'quality',b:'show',f:()=>hit(q('#confirmCard'))});
  if(!problems().length)return out({k:'submit',b:'show',f:()=>hit(q('#submitAnnotation'),1)});
  return out({k:'fill',p:{x:problems()[0]},b:'show',f:()=>hit(q('#checks'))})}

const bar={el:null,key:''};
function paintBar(){
  if(REC)return;let s=null;try{s=nextStep()}catch(e){console.warn('[guide]',e)}
  if(!bar.el){bar.el=mk('div',{id:'gBar'});bar.el.setAttribute('role','region');bar.el.setAttribute('aria-label','Next step');document.body.append(bar.el)}
  const small=store.get('vc_gsmall')==='1',key=s?[s.k,JSON.stringify(s.p||0),s.count||'',lang(),small].join('|'):'';
  bar.step=s;if(key===bar.key)return;bar.key=key;
  bar.el.style.display=s?'flex':'none';bar.el.classList.toggle('small',small);document.body.classList.toggle('g-on',!!s);
  bar.el.replaceChildren();if(!s)return;
  const main=mk('div',{className:'g-main'},mk('span',{className:'g-top',textContent:'👉 '+t('next')+(s.count?' · '+s.count:'')}),mk('span',{className:'g-txt',textContent:s.txt||t(s.k,s.p)}));
  if(s.pct!==undefined){const i=mk('i');i.style.width=Math.round(s.pct*100)+'%';main.append(mk('div',{className:'g-pct'},i))}
  bar.el.append(main);
  if(s.b)bar.el.append(mk('button',{type:'button',className:'g-go',textContent:t(s.b),onclick:()=>{const f=bar.step&&bar.step.f;if(f)f()}}));
  if(s.alt)bar.el.append(mk('button',{type:'button',className:'g-alt',textContent:t('fine'),onclick:()=>{const f=bar.step&&bar.step.alt;if(f)f();paintBar()}}));
  const min=mk('button',{type:'button',className:'g-min',textContent:'–',title:'Make this small',onclick:()=>{store.set('vc_gsmall','1');paintBar()}});min.setAttribute('aria-label','Make this small');
  bar.el.append(langSelect(),min,mk('button',{type:'button',className:'g-pill',textContent:'👉 '+t('next'),onclick:()=>{store.set('vc_gsmall','0');paintBar()}}))}

/* ---------- 2. tour ---------- */
const TOURS={
  home:[['#gBar','t_bar'],['.sidebar button[data-page=upload]','t_up'],['.sidebar button[data-page=conversations]','t_work'],['#bell','t_bell'],['#helpToggle','t_help']],
  annotate:[['#segBar','a_seg',e=>e.closest('.card')],['#editors textarea.transcript','a_text'],['#editors .chips','a_emo'],['#ptagBtns','a_tag',e=>e.closest('.card')],['.ann-head','a_save'],['#gBar','t_bar']]};
const tour={on:null,i:0};
const tourKey=n=>'vc_tour:'+n+':'+((user()||{}).userId||'');
function startTour(name){
  if(tour.on||q('#gModal'))return;store.set('vc_gsmall','0');paintBar();
  tour.on=name;tour.i=0;tour.shade=mk('div',{id:'gShade'});tour.hole=mk('div',{id:'gHole'});tour.card=mk('div',{className:'g-card'});
  tour.card.setAttribute('role','dialog');tour.shade.append(tour.hole,tour.card);tour.shade.addEventListener('click',e=>e.stopPropagation());document.body.append(tour.shade);drawStep()}
function endTour(){store.set(tourKey(tour.on),'1');tour.on=null;tour.shade.remove();const s=q('#sidebar');if(s&&innerWidth<=900)s.classList.remove('open')}
function target(st){const e=q(st[0]);return e&&st[2]?st[2](e)||e:e}
function drawStep(){
  const T=TOURS[tour.on],st=T[tour.i],side=q('#sidebar');
  if(side&&innerWidth<=900)side.classList.toggle('open',/sidebar/.test(st[0]));
  const e=target(st);if(!e||!e.getClientRects().length){if(tour.i<T.length-1){tour.i++;return drawStep()}return endTour()}
  if(st[0]!=='#gBar')e.scrollIntoView({block:'center'});
  const last=tour.i===T.length-1,row=mk('div',{className:'g-row'},langSelect(),mk('span',{className:'sp'}));
  if(!last)row.append(mk('button',{type:'button',textContent:t('skip'),onclick:endTour}));
  if(tour.i)row.append(mk('button',{type:'button',textContent:t('back'),onclick:()=>{tour.i--;drawStep()}}));
  const nx=mk('button',{type:'button',className:'p',textContent:t(last?'done':'go'),onclick:()=>{if(last)endTour();else{tour.i++;drawStep()}}});row.append(nx);
  tour.card.replaceChildren(mk('div',{className:'g-n',textContent:(tour.i+1)+' / '+T.length}),mk('div',{className:'g-t',textContent:t(st[1])}),row);
  placeStep();setTimeout(placeStep,220);nx.focus({preventScroll:true})}
function placeStep(){
  if(!tour.on)return;const e=target(TOURS[tour.on][tour.i]);if(!e)return;
  const r=e.getBoundingClientRect(),H=innerHeight,V=innerWidth,p=6,top=Math.max(4,r.top-p),bot=Math.min(H-4,r.bottom+p);
  Object.assign(tour.hole.style,{left:Math.max(2,r.left-p)+'px',top:top+'px',width:Math.min(V-4,r.width+2*p)+'px',height:Math.max(20,bot-top)+'px'});
  const c=tour.card,h=c.offsetHeight,w=c.offsetWidth;
  let y=bot+12;if(y+h>H-8)y=top-h-12;if(y<8)y=Math.max(8,H-h-8);
  c.style.top=y+'px';c.style.left=Math.max(12,Math.min(V-w-12,r.left))+'px'}
addEventListener('resize',placeStep);addEventListener('scroll',placeStep,true);
addEventListener('keydown',e=>{if(!tour.on)return;e.stopPropagation();if(e.key==='Escape')endTour()},true);
function maybeTour(){
  if(window.__NO_TOUR||tour.on||q('#gModal')||document.hidden)return;const u=user();if(!u||u.role!=='annotator')return;
  const pg=pageNow();
  if(pg==='dashboard'&&bar.step&&!store.get(tourKey('home')))startTour('home');
  else if(pg==='annotate'&&spk[0]&&spk[1]&&q('#editors textarea.transcript')&&!busyJob&&!store.get(tourKey('annotate')))startTour('annotate')}

/* ---------- 3. messages ---------- */
let central=[];
const who=()=>REC?'rec':((user()||{}).userId||'');
const seen=()=>{try{return JSON.parse(store.get('vc_seen:'+who()))||{}}catch(e){return{}}};
const markSeen=ids=>{const s=seen();ids.forEach(i=>s[i]=1);store.set('vc_seen:'+who(),JSON.stringify(s))};
async function loadNotices(){
  try{const r=await fetch('notices.json',{cache:'no-store'});if(!r.ok)return;const j=await r.json();if(!Array.isArray(j))return;
    let code=store.get('vc_language')||'';if(!REC){try{code=LANGS[userLanguage]||''}catch(e){}}
    central=j.filter(n=>n&&n.id&&n.text&&(!n.page||n.page===(REC?'record':'annotate'))&&(!n.langs||!code||n.langs.includes(code))&&(!n.until||Date.now()<Date.parse(n.until)+864e5))
      .map(n=>({id:String(n.id),must:n.level==='must',date:String(n.date||''),title:n.title,text:n.text}))}catch(e){}}
function messages(){
  const L=central.slice().reverse(),u=user();if(REC||!u)return L;
  const own=[];mine().forEach(c=>{
    if(c.status==='Rework')own.push({id:'rw:'+c.convId+':'+(c.qcComments||''),title:t('rework',{id:c.convId,x:''}),text:String(c.qcComments||''),act:()=>openAnnotation(c.convId)});
    if(c.status==='Approved')own.push({id:'ap:'+c.convId,title:t('approved',{id:c.convId}),text:'',quiet:true})});
  return own.filter(m=>!m.quiet||!seen()['ap0:'+m.id]).concat(L)}
let told=false;
function paintBell(){
  if(REC)return;const b=q('#bellN');if(!b||!user())return;
  /* old approvals from before this feature are not news */
  if(!store.get('vc_ap0:'+who())&&Object.keys(pageData).some(k=>pageData[k].r.conversations)){markSeen(mine().filter(c=>c.status==='Approved').map(c=>'ap0:ap:'+c.convId));store.set('vc_ap0:'+who(),'1')}
  const s=seen(),n=messages().filter(m=>!s[m.id]).length,v=n?String(n):'';if(b.textContent!==v)b.textContent=v;
  const rw=messages().find(m=>/^rw:/.test(m.id)&&!s[m.id]);
  if(rw&&told!==rw.id){told=rw.id;toast('🔔 '+pickText(rw.title)+(rw.text?' '+rw.text:''),'warn')}}
function openList(){
  const old=q('#gList');if(old){old.remove();return}
  const s=seen(),L=messages(),box=mk('div',{id:'gList'},mk('h3',{textContent:t('msgs')}));
  if(!L.length)box.append(mk('div',{textContent:t('none')}));
  L.slice(0,40).forEach(m=>{const d=mk('div',{className:'g-item'+(s[m.id]?'':' new')},mk('b',{textContent:pickText(m.title)}));
    const x=pickText(m.text);if(x)d.append(mk('p',{textContent:x}));
    if(m.act)d.append(mk('button',{type:'button',textContent:t('open'),onclick:()=>{box.remove();m.act()}}));box.append(d)});
  document.body.append(box);markSeen(L.map(m=>m.id));paintBell()}
document.addEventListener('click',e=>{const b=q('#gList');if(b&&!b.contains(e.target)&&!(e.target.closest&&e.target.closest('#bell')))b.remove()});
/* "must" messages: shown once in the middle of the screen, never during a call or an upload */
function showMust(){
  if(window.__NO_TOUR||q('#gModal')||tour.on||document.hidden)return;
  if(REC){if(!['setupScreen','homeScreen'].includes(screenNow()))return}else if(!user()||busyJob)return;
  const s=seen(),m=central.find(x=>x.must&&!s[x.id]);if(!m)return;
  const title=mk('h3'),text=mk('p'),ok=mk('button',{type:'button',className:'p'}),sel=langSelect();
  const fill=()=>{title.textContent=pickText(m.title);text.textContent=pickText(m.text);ok.textContent=t('ok')};fill();sel.addEventListener('change',fill);
  const box=mk('div',{id:'gModal'},mk('div',{className:'g-card'},title,text,mk('div',{className:'g-row'},sel,mk('span',{className:'sp'}),ok)));
  box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');
  ok.onclick=()=>{markSeen([m.id]);box.remove();paintBell()};document.body.append(box);ok.focus()}

/* ---------- 4. new version ---------- */
const verOf=h=>{const m=/app\.js\?v=([\w.-]+)/.exec(h||'');return m?m[1]:''};
const myVer=verOf(document.documentElement.innerHTML);let newVer='',lastTouch=Date.now();
['pointerdown','keydown'].forEach(n=>addEventListener(n,()=>{lastTouch=Date.now()},true));
async function checkVersion(){
  if(REC||!myVer||newVer)return;
  try{const r=await fetch('index.html',{cache:'reload'});if(!r.ok)return;const v=verOf(await r.text());
    let tried='';try{tried=sessionStorage.getItem('aap_upd')}catch(e){}
    if(v&&v!==myVer&&v!==tried)newVer=v}catch(e){}}
async function applyVersion(){
  if(busyJob&&!autoRun)return;
  try{if(unsaved())saveLocal()}catch(e){}
  if(unsaved())autoSave('update');if(autoRun)await autoRun;
  try{sessionStorage.setItem('aap_upd',newVer)}catch(e){}location.reload()}
function versionTick(){
  if(!newVer)return;
  const files=upOpen&&(spk[0]||spk[1]),free=!busyJob&&!files&&!['review','rules','users','export'].includes(pageNow())&&!tour.on&&!q('#gModal')&&au.paused&&q('#previewModal').style.display==='none';
  if(free&&Date.now()-lastTouch>60000){const v=newVer;applyVersion();newVer='';setTimeout(()=>{newVer=v},20000);return}
  if(files||busyJob||q('#gNew'))return;
  const n=mk('div',{id:'gNew'},mk('span',{textContent:t('newver')+' '}),mk('button',{type:'button',className:'btn',textContent:t('update'),onclick:e=>{e.target.disabled=true;applyVersion()}}));
  n.style.cssText='position:sticky;top:49px;z-index:40;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;background:#ecfdf5;border-bottom:1px solid #6ee7b7;color:#065f46;padding:8px 12px;font-size:14px';
  q('.topbar').after(n)}

/* ---------- recording app: one line for the screen that is open ---------- */
const screenNow=()=>{const s=[...document.querySelectorAll('.screen')].find(x=>x.style.display!=='none'&&x.offsetParent!==null);return s?s.id:''};
let recKey='';
function recTick(force){
  const s=screenNow();let host=true;try{host=myRole!=='guest'}catch(e){}
  const k={setupScreen:'r_setup',homeScreen:'r_home',waitingScreen:'r_wait',callScreen:host?'r_host':'r_guest',recordingScreen:'r_rec',processingScreen:'r_proc',qualityScreen:host?'r_qh':'r_qg'}[s];
  const key=k+lang();if(key===recKey&&!force)return;recKey=key;
  let b=q('#gRec');if(!b){b=mk('div',{id:'gRec'});b.setAttribute('role','status');const st=q('#status');if(!st)return;st.after(b)}
  b.style.display=k?'':'none';if(k)b.replaceChildren(mk('span',{textContent:'👉 '+t(k)}),langSelect())}

/* ---------- start ---------- */
const safe=f=>()=>{try{f()}catch(e){console.warn('[guide]',e)}};
if(REC){
  setInterval(safe(recTick),700);safe(recTick)();
  loadNotices().then(safe(showMust));setInterval(safe(showMust),4000);setInterval(loadNotices,600000);
}else{
  const hp=q('#helpPanel');if(hp){const b=mk('button',{type:'button',id:'tourAgain',className:'btn btn-p',textContent:t('again'),onclick:()=>{hp.style.display='none';
      const pg=pageNow();if(pg==='annotate'&&q('#editors textarea.transcript'))startTour('annotate');else{navTo('dashboard');setTimeout(safe(()=>{paintBar();startTour('home')}),300)}}});
    b.style.width='100%';hp.prepend(b);q('#helpToggle').addEventListener('click',()=>{b.textContent=t('again')})}
  const bl=q('#bell');if(bl)bl.onclick=safe(openList);
  const g=q('#annotateGuide');if(g)g.style.display='none';   // the tour and the bar replace the old text box
  setInterval(safe(()=>{if(document.hidden||!user()){if(!user()&&bar.el){bar.el.style.display='none';bar.key='';document.body.classList.remove('g-on')}return}
    paintBar();paintBell();showMust();maybeTour();versionTick()}),900);
  loadNotices();setInterval(loadNotices,300000);
  setTimeout(checkVersion,20000);setInterval(checkVersion,300000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){loadNotices();checkVersion()}});
  /* reviewer decisions reach people who keep the page open all day */
  setInterval(safe(()=>{const u=user();if(!u||document.hidden||busyJob)return;const c=convQuery();
    api(c.body,1).then(r=>{if(user()&&user().userId===u.userId){pageData[c.key]={r,j:JSON.stringify(r)};if(pageNow()==='conversations')drawConversations(r)}}).catch(()=>{})}),600000*(.9+Math.random()*.3));
}
})();
