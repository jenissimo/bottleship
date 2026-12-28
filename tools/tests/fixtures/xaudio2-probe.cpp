// XAudio2 2.7 as a program uses it: tones, a stream that is fed from its callbacks, an ADPCM loop, the volume meter.
// Writes what it saw to xaudio2.txt beside itself. The lines before "times" are the same on Windows; the harness scenario
// tools/harness/regression/xaudio2-sound.harness.ts has them from there. "silent" as an argument sets the master volume to 0.
// Built by tools/build-xaudio2-probe.ps1. The interfaces are written out here: XAudio2.h of 2.7 is not in the Windows SDK.
#include <windows.h>
#include <objbase.h>
#include <mmreg.h>
#include <math.h>
#include <stdio.h>
#include <stdarg.h>

struct IVoice;
#pragma pack(push, 1)
struct Buffer { UINT32 flags, bytes; const BYTE* data; UINT32 playBegin, playLength, loopBegin, loopLength, loopCount; void* context; };
struct State { void* context; UINT32 queued; UINT64 played; };
struct Send { UINT32 flags; IVoice* voice; };
struct Sends { UINT32 count; Send* sends; };
struct EffectDescriptor { IUnknown* effect; BOOL enabled; UINT32 channels; };
struct EffectChain { UINT32 count; EffectDescriptor* effects; };
struct Levels { float* peak; float* rms; UINT32 channels; };
#pragma pack(pop)

struct IVoiceCallback {
    virtual void __stdcall OnVoiceProcessingPassStart(UINT32) = 0;
    virtual void __stdcall OnVoiceProcessingPassEnd() = 0;
    virtual void __stdcall OnStreamEnd() = 0;
    virtual void __stdcall OnBufferStart(void*) = 0;
    virtual void __stdcall OnBufferEnd(void*) = 0;
    virtual void __stdcall OnLoopEnd(void*) = 0;
    virtual void __stdcall OnVoiceError(void*, HRESULT) = 0;
};
struct IVoice {
    virtual void __stdcall GetVoiceDetails(void*) = 0;
    virtual HRESULT __stdcall SetOutputVoices(const Sends*) = 0;
    virtual HRESULT __stdcall SetEffectChain(const EffectChain*) = 0;
    virtual HRESULT __stdcall EnableEffect(UINT32, UINT32) = 0;
    virtual HRESULT __stdcall DisableEffect(UINT32, UINT32) = 0;
    virtual void __stdcall GetEffectState(UINT32, BOOL*) = 0;
    virtual HRESULT __stdcall SetEffectParameters(UINT32, const void*, UINT32, UINT32) = 0;
    virtual HRESULT __stdcall GetEffectParameters(UINT32, void*, UINT32) = 0;
    virtual HRESULT __stdcall SetFilterParameters(const void*, UINT32) = 0;
    virtual void __stdcall GetFilterParameters(void*) = 0;
    virtual HRESULT __stdcall SetOutputFilterParameters(IVoice*, const void*, UINT32) = 0;
    virtual void __stdcall GetOutputFilterParameters(IVoice*, void*) = 0;
    virtual HRESULT __stdcall SetVolume(float, UINT32) = 0;
    virtual void __stdcall GetVolume(float*) = 0;
    virtual HRESULT __stdcall SetChannelVolumes(UINT32, const float*, UINT32) = 0;
    virtual void __stdcall GetChannelVolumes(UINT32, float*) = 0;
    virtual HRESULT __stdcall SetOutputMatrix(IVoice*, UINT32, UINT32, const float*, UINT32) = 0;
    virtual void __stdcall GetOutputMatrix(IVoice*, UINT32, UINT32, float*) = 0;
    virtual void __stdcall DestroyVoice() = 0;
};
struct ISourceVoice : IVoice {
    virtual HRESULT __stdcall Start(UINT32, UINT32) = 0;
    virtual HRESULT __stdcall Stop(UINT32, UINT32) = 0;
    virtual HRESULT __stdcall SubmitSourceBuffer(const Buffer*, const void*) = 0;
    virtual HRESULT __stdcall FlushSourceBuffers() = 0;
    virtual HRESULT __stdcall Discontinuity() = 0;
    virtual HRESULT __stdcall ExitLoop(UINT32) = 0;
    virtual void __stdcall GetState(State*) = 0;
    virtual HRESULT __stdcall SetFrequencyRatio(float, UINT32) = 0;
    virtual void __stdcall GetFrequencyRatio(float*) = 0;
    virtual HRESULT __stdcall SetSourceSampleRate(UINT32) = 0;
};
struct IEngine : IUnknown {
    virtual HRESULT __stdcall GetDeviceCount(UINT32*) = 0;
    virtual HRESULT __stdcall GetDeviceDetails(UINT32, void*) = 0;
    virtual HRESULT __stdcall Initialize(UINT32, UINT32) = 0;
    virtual HRESULT __stdcall RegisterForCallbacks(void*) = 0;
    virtual void __stdcall UnregisterForCallbacks(void*) = 0;
    virtual HRESULT __stdcall CreateSourceVoice(ISourceVoice**, const WAVEFORMATEX*, UINT32, float, IVoiceCallback*, const Sends*, const EffectChain*) = 0;
    virtual HRESULT __stdcall CreateSubmixVoice(IVoice**, UINT32, UINT32, UINT32, UINT32, const Sends*, const EffectChain*) = 0;
    virtual HRESULT __stdcall CreateMasteringVoice(IVoice**, UINT32, UINT32, UINT32, UINT32, const EffectChain*) = 0;
};

static const GUID CLSID_ENGINE = { 0x5a508685, 0xa254, 0x4fba, { 0x9b, 0x82, 0x9a, 0x24, 0xb0, 0x03, 0x06, 0xaf } };
static const GUID IID_ENGINE = { 0x8bcf1f58, 0x9fe7, 0x4583, { 0x8a, 0xc6, 0xe2, 0xad, 0xc4, 0x65, 0xc8, 0xbb } };
static const GUID CLSID_METER = { 0xcac1105f, 0x619b, 0x4d04, { 0x83, 0x1a, 0x44, 0xe1, 0xcb, 0xf1, 0x2d, 0x57 } };
static const UINT32 END_OF_STREAM = 0x40;

static char report[8192], times[1024];
static void add(char* to, const char* format, ...) {
    va_list args;
    va_start(args, format);
    vsprintf(to + strlen(to), format, args);
    va_end(args);
}
static double now() {
    LARGE_INTEGER count, frequency;
    QueryPerformanceCounter(&count);
    QueryPerformanceFrequency(&frequency);
    return count.QuadPart * 1000.0 / frequency.QuadPart;
}

struct Callback : IVoiceCallback {
    char log[512];
    HANDLE ended;
    LONG ends, streamEnds, loops;
    Callback() : ends(0), streamEnds(0), loops(0) { log[0] = 0; ended = CreateSemaphoreA(0, 0, 1000, 0); }
    void note(char what, void* context) { if (strlen(log) < 480) sprintf(log + strlen(log), "%c%u ", what, (UINT32)(UINT_PTR)context); }
    void __stdcall OnVoiceProcessingPassStart(UINT32) {}
    void __stdcall OnVoiceProcessingPassEnd() {}
    void __stdcall OnStreamEnd() { note('Z', 0); InterlockedIncrement(&streamEnds); ReleaseSemaphore(ended, 1, 0); }
    void __stdcall OnBufferStart(void* context) { note('S', context); }
    void __stdcall OnBufferEnd(void* context) { note('E', context); InterlockedIncrement(&ends); ReleaseSemaphore(ended, 1, 0); }
    void __stdcall OnLoopEnd(void* context) { note('L', context); InterlockedIncrement(&loops); }
    void __stdcall OnVoiceError(void*, HRESULT) { note('X', 0); }
};

static WAVEFORMATEX wave(WORD tag, WORD channels, DWORD rate, WORD bits) {
    WAVEFORMATEX f = { tag, channels, rate, rate * channels * bits / 8, (WORD)(channels * bits / 8), bits, 0 };
    return f;
}

static short tone[11025];
static float chunk[2][2400 * 2];
static BYTE adpcm[256 * 40];

int main(int argc, char** argv) {
    const bool silent = argc > 1 && !strcmp(argv[1], "silent");
    CoInitializeEx(0, COINIT_MULTITHREADED);
    IEngine* engine = 0;
    IVoice *master = 0, *room = 0;
    HRESULT hr = CoCreateInstance(CLSID_ENGINE, 0, CLSCTX_INPROC_SERVER, IID_ENGINE, (void**)&engine);
    add(report, "create %x\n", hr);
    if (!FAILED(hr)) {
        UINT32 devices = 0;
        hr = engine->GetDeviceCount(&devices);
        add(report, "device %x %d\n", hr, devices > 0);
        add(report, "initialize %x\n", engine->Initialize(0, 1));
        add(report, "master %x\n", engine->CreateMasteringVoice(&master, 0, 0, 0, 0, 0));
        master->SetVolume(silent ? 0.0f : 1.0f, 0);
        IUnknown* meter = 0;
        CoCreateInstance(CLSID_METER, 0, CLSCTX_INPROC_SERVER, IID_IUnknown, (void**)&meter);
        EffectDescriptor effect = { meter, TRUE, 2 };
        EffectChain chain = { 1, &effect };
        add(report, "submix %x\n", engine->CreateSubmixVoice(&room, 2, 48000, 0, 0, 0, meter ? &chain : 0));
        if (meter) meter->Release();
        Send send = { 0, room };
        Sends sends = { 1, &send };

        // Three buffers of half a second, 441 Hz: 50 frames for a period, so the buffers join without a step.
        for (int i = 0; i < 11025; i++) tone[i] = (short)(16384 * sin(i * 3.14159265358979 / 25));
        WAVEFORMATEX format = wave(WAVE_FORMAT_PCM, 1, 22050, 16);
        Callback calls;
        ISourceVoice* voice = 0;
        hr = engine->CreateSourceVoice(&voice, &format, 0, 2.0f, &calls, &sends, 0);
        float both[2] = { 0.5f, 0.25f };
        add(report, "tone %x %x", hr, voice->SetOutputMatrix(room, 1, 2, both, 0));
        for (UINT_PTR i = 1; i <= 3; i++) {
            Buffer b = { 0, sizeof tone, (BYTE*)tone, 0, 0, 0, 0, 0, (void*)i };
            hr = voice->SubmitSourceBuffer(&b, 0);
        }
        State state;
        voice->GetState(&state);
        add(report, " %x queued %u context %u played %u\n", hr, state.queued, (UINT32)(UINT_PTR)state.context, (UINT32)state.played);
        float peak[2] = { 0, 0 }, rms[2] = { 0, 0 }, best[2] = { 0, 0 }, bestRms[2] = { 0, 0 };
        Levels levels = { peak, rms, 2 };
        UINT32 moves = 0;
        double began = now(), stepAt = began, longest = 0;
        voice->Start(0, 0);
        for (UINT64 last = 0; now() - began < 8000;) {
            Sleep(10);
            voice->GetState(&state);
            const double t = now();
            if (state.played < last) add(report, "went back from %u to %u\n", (UINT32)last, (UINT32)state.played);
            if (state.played != last) { if (last && t - stepAt > longest) longest = t - stepAt; moves++; stepAt = t; last = state.played; }
            if (meter && !FAILED(room->GetEffectParameters(0, &levels, sizeof levels)))
                for (int c = 0; c < 2; c++) { if (peak[c] > best[c]) best[c] = peak[c]; if (rms[c] > bestRms[c]) bestRms[c] = rms[c]; }
            if (!state.queued) break;
        }
        add(times, "tone %d ms, %u moves, longest wait %d ms\n", (int)(now() - began), moves, (int)longest);
        Sleep(60);
        voice->GetState(&state);
        add(report, "tone played %u queued %u: %s\n", (UINT32)state.played, state.queued, calls.log);
        add(report, "meter peak %d %d rms %d %d\n", (int)(best[0] * 100 + 0.5), (int)(best[1] * 100 + 0.5), (int)(bestRms[0] * 100 + 0.5), (int)(bestRms[1] * 100 + 0.5));
        voice->DestroyVoice();

        // 20 buffers of 50 ms, two of them queued at a time; the end of one brings the next.
        for (int i = 0; i < 2400; i++) for (int k = 0; k < 2; k++) chunk[k][i * 2] = chunk[k][i * 2 + 1] = 0.25f * (float)sin(i * 3.14159265358979 / 60);
        WAVEFORMATEX floats = wave(WAVE_FORMAT_IEEE_FLOAT, 2, 48000, 32);
        Callback feed;
        engine->CreateSourceVoice(&voice, &floats, 0, 2.0f, &feed, &sends, 0);
        began = now();
        UINT32 sent = 0, starved = 0;
        for (; sent < 20; sent++) {
            if (sent >= 2 && WaitForSingleObject(feed.ended, 3000)) { add(report, "no end of buffer %u\n", sent - 1); break; }
            voice->GetState(&state);
            if (sent >= 2 && !state.queued) starved++;
            Buffer b = { sent == 19 ? END_OF_STREAM : 0, sizeof chunk[0], (BYTE*)chunk[sent & 1], 0, 0, 0, 0, 0, (void*)(UINT_PTR)(sent + 1) };
            voice->SubmitSourceBuffer(&b, 0);
            if (!sent) voice->Start(0, 0);
        }
        while (!feed.streamEnds && !WaitForSingleObject(feed.ended, 3000)) {}
        add(times, "stream %d ms, starved %u\n", (int)(now() - began), starved);
        Sleep(60);
        voice->GetState(&state);
        add(report, "stream sent %u ends %d streamEnds %d played %u queued %u\n", sent, feed.ends, feed.streamEnds, (UINT32)state.played, state.queued);
        voice->DestroyVoice();

        // MS ADPCM at one and a half times its speed, its second half twice more.
        const int perBlock = (256 - 7) * 2 + 2, blocks = sizeof adpcm / 256;
        for (int b = 0; b < blocks; b++) {
            BYTE* p = adpcm + b * 256;
            p[0] = 0; p[1] = 64; p[2] = 0; p[3] = p[4] = p[5] = p[6] = 0;
            for (int i = 7; i < 256; i++) p[i] = (i / 8) & 1 ? 0x11 : 0xff;
        }
        struct { WAVEFORMATEX f; WORD perBlock, count; short coefficients[14]; } ms = { wave(WAVE_FORMAT_ADPCM, 1, 22050, 4), (WORD)perBlock, 7,
            { 256, 0, 512, -256, 0, 0, 192, 64, 240, 0, 460, -208, 392, -232 } };
        ms.f.nBlockAlign = 256;
        ms.f.nAvgBytesPerSec = 22050 * 256 / perBlock;
        ms.f.cbSize = 32;
        Callback looping;
        hr = engine->CreateSourceVoice(&voice, &ms.f, 0, 2.0f, &looping, &sends, 0);
        voice->SetFrequencyRatio(1.5f, 0);
        Buffer b = { 0, sizeof adpcm, adpcm, 0, 0, (UINT32)(perBlock * (blocks / 2)), 0, 2, (void*)7 };
        add(report, "adpcm %x %x", hr, voice->SubmitSourceBuffer(&b, 0));
        began = now();
        voice->Start(0, 0);
        const DWORD waited = WaitForSingleObject(looping.ended, 8000);
        add(times, "adpcm %d ms\n", (int)(now() - began));
        Sleep(60);
        voice->GetState(&state);
        add(report, " %u played %u of %u: %s\n", waited, (UINT32)state.played, (UINT32)(perBlock * blocks * 2), looping.log);
        voice->DestroyVoice();
        room->DestroyVoice();
        master->DestroyVoice();
        add(report, "release %u\n", engine->Release());
    }
    add(report, "times\n%s", times);
    char path[MAX_PATH];
    GetModuleFileNameA(0, path, MAX_PATH);
    strcpy(strrchr(path, '\\') + 1, "xaudio2.txt");
    DWORD written;
    HANDLE file = CreateFileA(path, GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0);
    WriteFile(file, report, (DWORD)strlen(report), &written, 0);
    CloseHandle(file);
    return 0;
}