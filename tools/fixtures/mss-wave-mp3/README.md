Self-generated 250ms 660Hz tone, mono22050Hz, MP3 at48kbit/s wrapped in RIFF/WAVE WAVE_FORMAT_MPEGLAYER3. Contains no game audio.

ffmpeg -f lavfi -i sine=frequency=660:sample_rate=22050:duration=0.25 -ac 1 -c:a libmp3lame -b:a 48k -f wav own-tone.wav

own-tone.ogg: self-generated 300 ms 440 Hz tone, mono 22050 Hz, Ogg Vorbis.

ffmpeg -f lavfi -i sine=frequency=440:sample_rate=22050:duration=0.3 -ac 1 -c:a libvorbis -q:a 0 own-tone.ogg

Microsoft format contract: https://learn.microsoft.com/en-us/windows/win32/api/mmreg/ns-mmreg-mpeglayer3waveformat
