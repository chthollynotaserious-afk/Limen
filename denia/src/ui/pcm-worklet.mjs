// This processor runs on the microphone's audio rendering thread. Leave
// the output silent so the microphone never loops into the speaker.
class DeniaInput extends AudioWorkletProcessor {
  process([input]) {
    if (input?.[0]?.length) this.port.postMessage(input[0]);
    return true;
  }
}
registerProcessor('denia-input',DeniaInput);
