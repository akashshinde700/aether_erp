"""Hinglish narration with OmniVoice, cloning VoiceStudio's synthetic 'Helpdesk' voice (female, Indian accent).
Usage: python tts.py lines.json out_dir      (lines.json: [{"id": "...", "text": "..."}])"""
import json, sys, pathlib, torch, soundfile as sf
from omnivoice import OmniVoice

REF = r"C:\Users\ACER\Downloads\aether_media\voicestudio\backend\assets\samples\voice_design\demo_voice_design_indian_support_agent.wav"
REF_TEXT = "Thank you for calling VoiceStudio support. I can see your account here. Let's get this sorted out together."

lines = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
model = OmniVoice.from_pretrained("k2-fsa/OmniVoice", device_map="cuda:0", dtype=torch.float16)
prompt = model.create_voice_clone_prompt(ref_audio=REF, ref_text=REF_TEXT)
for ln in lines:
    dst = out / f"{ln['id']}.wav"
    if dst.exists() and not ln.get("force"):
        continue
    audio = model.generate(text=ln["text"], voice_clone_prompt=prompt, num_step=32, speed=ln.get("speed", 1.0))
    sf.write(dst, audio[0], 24000)
    print(f"{ln['id']}\t{len(audio[0]) / 24000:.1f}s", flush=True)
