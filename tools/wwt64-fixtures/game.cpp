// Lumen Drift. One fixed simulation step and one triangle list per call.
#include "draw-input.h"

namespace {
struct Drop {
    int x, y8;
    unsigned kind; // 0 free, 1 ember, 2 crystal
};

struct Game {
    unsigned tick, score, lives, wave, seed, next, serial, shield;
    int x;
    Drop drops[8];

    void reset() {
        tick = score = serial = shield = 0;
        lives = 3;
        x = 32;
        wave = 1;
        seed = 0x7a5b;
        next = 24;
        for (auto &d : drops) d.kind = 0;
        drops[0] = {32, 14 * 8, 1};
        drops[1] = {16, 27 * 8, 2};
        drops[2] = {48, 38 * 8, 1};
    }

    void spawn() {
        for (auto &d : drops) {
            if (d.kind) continue;
            seed = seed * 1664525u + 1013904223u;
            const int lane = 5 + int((seed >> 16) % 54);
            const unsigned phase = serial++ % 4;
            d = {phase == 2 ? x : lane, 4 * 8, phase == 1 ? 2u : 1u};
            next = 32 - 2 * wave;
            break;
        }
    }

    void step(unsigned keys) {
        if (!wave || (keys & 4)) return reset();
        if (!lives) return;
        ++tick;
        if (wave < 9 && tick % 600 == 0) ++wave;
        if (shield) --shield;
        if ((keys & 3) == 1 && x > 5) --x;
        if ((keys & 3) == 2 && x < 58) ++x;
        if (!--next) spawn();
        for (auto &d : drops) {
            if (!d.kind) continue;
            d.y8 += 5 + wave;
            const int y = d.y8 / 8;
            if (y >= 49 && y <= 57 && d.x >= x - 4 && d.x <= x + 4) {
                if (d.kind == 2) score += 5;
                else if (!shield) {
                    --lives;
                    shield = 60;
                }
                d.kind = 0;
                if (!lives) break;
            } else if (y >= 68) {
                if (d.kind == 1) ++score;
                d.kind = 0;
            }
        }
    }

    unsigned checksum() const {
        // Hash only observable simulation state. Reusing an empty slot leaves its coordinates stale.
        unsigned h = 2166136261u;
        auto mix = [&](unsigned word) { h = (h ^ word) * 16777619u; };
        mix(tick); mix(score); mix(lives); mix(wave); mix(seed);
        mix(next); mix(serial); mix(shield); mix(x);
        for (const auto &d : drops) {
            mix(d.kind);
            if (d.kind) { mix(d.x); mix(d.y8); }
        }
        return h;
    }
};

constexpr unsigned ice = 0xcffff5, mint = 0x21efc9, gold = 0xffd267, coral = 0xff574b;
constexpr unsigned sky = 0x0c1030, ink = 0x090e26, dim = 0x363565;
constexpr unsigned glyph(unsigned a, unsigned b, unsigned c, unsigned d, unsigned e) {
    return a | b << 3 | c << 6 | d << 9 | e << 12;
}
constexpr unsigned digits[] = {
    glyph(7,5,5,5,7), glyph(2,6,2,2,7), glyph(7,1,7,4,7), glyph(7,1,7,1,7), glyph(5,5,7,1,1),
    glyph(7,4,7,1,7), glyph(7,4,7,5,7), glyph(7,1,1,2,2), glyph(7,5,7,5,7), glyph(7,5,7,1,7),
};

struct Canvas {
    static constexpr unsigned capacity = 3072;
    Vertex vertices[capacity];
    unsigned count;
    bool overflow;

    void point(int x, int y, unsigned color) {
        Vertex &v = vertices[count++];
        v.position[0] = x * (1.0f / 32) - 1;
        v.position[1] = 1 - y * (1.0f / 32);
        v.position[2] = 0;
        v.position[3] = 1;
        v.color[0] = ((color >> 16) & 255) * (1.0f / 255);
        v.color[1] = ((color >> 8) & 255) * (1.0f / 255);
        v.color[2] = (color & 255) * (1.0f / 255);
        v.color[3] = 1;
    }

    void rect(int x, int y, int w, int h, unsigned top, unsigned bottom) {
        if (count + 6 > capacity) { overflow = true; return; }
        point(x, y, top); point(x + w, y, top); point(x, y + h, bottom);
        point(x, y + h, bottom); point(x + w, y, top); point(x + w, y + h, bottom);
    }

    void rect(int x, int y, int w, int h, unsigned color) { rect(x, y, w, h, color, color); }

    void letter(int x, int y, unsigned pattern, unsigned color) {
        for (int row = 0; row < 5; ++row, pattern >>= 3) {
            const unsigned bits = pattern & 7;
            if (!bits) continue;
            if (bits == 5) {
                rect(x, y + row, 1, 1, color);
                rect(x + 2, y + row, 1, 1, color);
            } else {
                const int start = bits & 4 ? 0 : bits & 2 ? 1 : 2;
                const int end = bits & 1 ? 3 : bits & 2 ? 2 : 1;
                rect(x + start, y + row, end - start, 1, color);
            }
        }
    }

    void hud(const Game &g) {
        rect(0, 0, 64, 9, ink);
        rect(0, 8, 64, 1, dim);
        rect(0, 8, int(g.tick % 600) * 64 / 600 + 1, 1, mint);
        rect(2, 3, 3, 3, gold);
        rect(3, 2, 1, 5, 0xffefaa);
        unsigned score = g.score;
        for (int x = 19; x >= 7; x -= 4, score /= 10) letter(x, 2, digits[score % 10], ice);
        letter(29, 2, glyph(5,5,5,5,2), mint);
        letter(33, 2, digits[g.wave], mint);
        for (unsigned i = 0; i < 3; ++i) {
            const int x = 43 + 7 * i;
            const unsigned color = i < g.lives ? coral : dim;
            rect(x, 2, 2, 1, color); rect(x + 3, 2, 2, 1, color);
            rect(x, 3, 5, 2, color); rect(x + 1, 5, 3, 1, color); rect(x + 2, 6, 1, 1, color);
        }
    }

    void endCard() {
        constexpr unsigned over[] = {
            glyph(7,4,5,5,7), glyph(2,5,7,5,5), glyph(5,7,7,5,5), glyph(7,4,6,4,7), 0,
            digits[0], glyph(5,5,5,5,2), glyph(7,4,6,4,7), glyph(6,5,6,5,5)
        };
        constexpr unsigned retry[] = {
            glyph(6,5,6,5,5), glyph(7,4,6,4,7), glyph(7,2,2,2,2), glyph(6,5,6,5,5), glyph(5,5,2,2,2)
        };
        rect(9, 21, 46, 23, dim);
        rect(10, 22, 44, 21, ink);
        rect(11, 22, 42, 1, coral);
        for (int i = 0; i < 9; ++i) letter(15 + 4 * i, 26, over[i], ice);
        rect(17, 34, 7, 7, mint);
        letter(19, 35, retry[0], ink);
        for (int i = 0; i < 5; ++i) letter(28 + 4 * i, 35, retry[i], mint);
    }

    void draw(const Game &g) {
        count = 0;
        overflow = false;
        rect(0, 0, 64, 64, sky, 0x412665);
        for (int i = 0; i < 25; ++i) {
            const int x = (i * 37 + 7) % 64;
            const int y = (i * 43 + g.tick / (1 + i % 4)) % 64;
            rect(x, y, 1, i % 4 ? 1 : 2, i % 4 ? 0x66629f : 0xa5a3da);
        }
        for (const auto &d : g.drops) {
            const int x = d.x, y = d.y8 / 8;
            if (d.kind == 1) {
                rect(x - 1, y - 8, 3, 7, 0x48204b, coral);
                rect(x - 3, y - 1, 7, 3, 0xad2857);
                rect(x - 2, y - 2, 5, 5, coral);
                rect(x - 1, y - 1, 3, 3, 0xff9748);
                rect(x, y, 1, 2, 0xffe697);
            } else if (d.kind == 2) {
                rect(x - 3, y, 7, 1, gold);
                rect(x - 2, y - 1, 5, 3, gold);
                rect(x - 1, y - 2, 3, 5, gold);
                rect(x, y - 3, 1, 7, 0xfff2b7);
                rect(x - 1, y - 1, 2, 2, 0xffffff);
            }
        }
        const int x = g.x;
        rect(x - 1, 56, 3, 5 + int((g.tick >> 2) & 1), mint, 0x513eb7);
        rect(x, 56, 1, 3, ice);
        rect(x - 4, 54, 9, 3, 0x138bbc);
        rect(x - 3, 53, 7, 2, mint);
        rect(x - 2, 51, 5, 4, mint);
        rect(x - 1, 50, 3, 5, ice);
        rect(x, 49, 1, 2, ice);
        rect(x - 1, 53, 3, 2, sky);
        rect(x, 52, 1, 1, 0x9c68da);
        if (g.shield && (g.shield & 4)) {
            rect(x - 5, 48, 11, 1, ice);
            rect(x - 5, 49, 1, 9, ice); rect(x + 5, 49, 1, 9, ice);
        }
        hud(g);
        if (!g.lives) endCard();
    }
};

Game game;
Canvas canvas;
} // namespace

extern "C" unsigned game_step(unsigned keys, unsigned *out, const Vertex **vertices) {
    game.step(keys);
    canvas.draw(game);
    *vertices = canvas.vertices;
    if (out) {
        out[0] = game.tick;
        out[1] = game.score;
        out[2] = game.lives;
        out[3] = game.x;
        out[4] = game.lives == 0;
        out[5] = game.wave;
        out[6] = canvas.count;
        out[7] = game.checksum();
    }
    return canvas.overflow ? 0 : canvas.count;
}
