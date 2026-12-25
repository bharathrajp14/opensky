// A new desktop frame can drown out a correction to the previous answer.
// Recognize only explicit conversation cues. An ambiguous follow-up, a visual
// question or a request to act still goes through the normal desktop path.
const revision =
  /^(?:(?:can|could) you |please )?(?:make (?:it|that) (?:shorter|longer|more formal|simpler)|(?:translate (?:it|that) (?:in)?to|change (?:it|that) back to) (?:tamil|english|telugu|hindi|tanglish))[?!.]*$/;
const followUps = [
  revision,
  /^what did we just do[?!.]*$/,
  /^(?:why|how come|why is that|what do you mean(?: by that)?)[?!.]*$/,
  /^(?:(?:can|could) you |please )?(?:tell me more|explain that|give me an example|say that again|summarize that)[?!.]*$/,
  /^(?:what|which (?:one|option|name)) did (?:i|you|we) (?:just |originally )?(?:say|ask|mean|mention|choose|pick|recommend|call|decide|discuss)\b/,
  /^what (?:was|were) (?:my|your|our) (?:last|previous|original|first) (?:answer|question|message|choice)\b/,
  /^(?:what were we (?:talking about|discussing)|do you remember what (?:i|we) (?:said|asked|discussed))\b/,
  /^(?:can you )?(?:repeat|rephrase|explain|summarize) (?:that answer|your (?:last |previous )?(?:answer|reply)|our conversation)\b/,
  /^(?:(?:no|actually|sorry)[, ]+)?(?:i (?:meant|was (?:asking|talking) about|had that backwards)|that(?:'s| is) not what i (?:meant|asked)|you misunderstood (?:me|my question))\b/,
  /^why (?:did you |do you (?:keep )?)(?:misunderstand|misread) (?:me|my question)\b/,
];
const visual =
  /\b(?:screen|screenshot|display|visible|selected|highlighted|window|tab|page|link|button|dialog|menu|field|panel|cursor|icon|sidebar|error|heading|document|image|on the (?:left|right))\b/;
const action =
  /\b(?:click|press|select|open|close|launch|switch|scroll|type|copy|paste|move|drag|search|show|point|read|send|save|delete|run|play|do it|do that|try again|go to|bring up|navigate|take me|fill in)\b/;

function conversation(text, history, preferences) {
  if (typeof text !== "string" || !history.length) return;
  const question = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ");
  if (
    visual.test(question) ||
    action.test(question) ||
    !followUps.some((pattern) => pattern.test(question))
  )
    return;
  return [
    {
      role: "system",
      content: [
        "Answer briefly from the conversation. Use the user's latest correction to resolve references, even if it contradicts an earlier answer. If the conversation does not say, ask for clarification. No current screen or desktop actions are available for this reply.",
        preferences,
      ]
        .filter(Boolean)
        .join("\n"),
    },
    ...history,
    { role: "user", content: text },
  ];
}
module.exports = { conversation, revision };
