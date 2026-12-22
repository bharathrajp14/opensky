// Only render dictated text. A romanized word must never become a shortcut,
// an approval, or a new instruction to the desktop.
const vowels = {
  அ: "a",
  ஆ: "aa",
  இ: "i",
  ஈ: "ee",
  உ: "u",
  ஊ: "oo",
  எ: "e",
  ஏ: "ae",
  ஐ: "ai",
  ஒ: "o",
  ஓ: "o",
  ஔ: "au",
  ஃ: "h",
};
const marks = {
  "ா": "aa",
  "ி": "i",
  "ீ": "ee",
  "ு": "u",
  "ூ": "oo",
  "ெ": "e",
  "ே": "ae",
  "ை": "ai",
  "ொ": "o",
  "ோ": "o",
  "ௌ": "au",
  "்": "",
};
const consonants = {
  க: "k",
  ங: "ng",
  ச: "ch",
  ஞ: "nj",
  ட: "d",
  ண: "n",
  த: "th",
  ந: "n",
  ப: "p",
  ம: "m",
  ய: "y",
  ர: "r",
  ல: "l",
  வ: "v",
  ழ: "zh",
  ள: "l",
  ற: "r",
  ன: "n",
  ஜ: "j",
  ஷ: "sh",
  ஸ: "s",
  ஹ: "h",
  ஶ: "sh",
};
// Common spoken forms and English loanwords whose spellings don't follow
// letter-by-letter Tamil transliteration. Match whole Tamil runs only.
const spellings = {
  பண்றேன்: "pannuren",
  பண்ணுறேன்: "pannuren",
  பண்ணுங்க: "pannunga",
  சொல்றது: "solradhu",
  புரிஞ்சுக்குற: "purinjukkura",
  மாதிரி: "maadhiri",
  இந்த: "indha",
  வந்து: "vandhu",
  எப்படி: "eppadi",
  இருக்கு: "irukku",
  ஃபைல்: "file",
  பைல்: "file",
  ஓபன்: "open",
  ஓப்பன்: "open",
  டைப்: "type",
  ஸ்கிரீன்: "screen",
  மெசேஜ்: "message",
  ஈமெயில்: "email",
  பிரவுசர்: "browser",
  பிரௌசர்: "browser",
  கால்குலேட்டர்: "calculator",
};
function romanize(word) {
  word = word.normalize("NFC");
  if (Object.hasOwn(spellings, word)) return spellings[word];
  let result = "";
  for (let i = 0; i < word.length; i++) {
    const letter = word[i];
    let sound = consonants[letter];
    if (!sound) {
      result += vowels[letter] ?? letter;
      continue;
    }
    const prior = word[i - 1] === "்" ? word[i - 2] : undefined;
    if (letter === "க" && prior === "ங") sound = "";
    if (letter === "ச" && prior === "ஞ") sound = "";
    if (letter === "த" && (prior === "ந" || (i && !prior))) sound = "dh";
    const mark = marks[word[i + 1]];
    if (mark !== undefined) i++;
    result += sound + (mark ?? "a");
  }
  return result;
}
function tanglish(text) {
  return text.replace(/[\u0b83-\u0bcd\u0bd7]+/gu, romanize);
}
module.exports = { tanglish };
