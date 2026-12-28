// What a program compiled against the VS2015+ C++ library sees of MSVCP140.dll.
//
// The compiler inlines most of iostreams into the program: std::filebuf and std::stringbuf are
// the program's own code, derived from classes that the DLL exports. So this object code reads
// the DLL's layouts, calls through its vtables and is called back through its own. Every result
// goes into a text; expected.txt is what the text is on Windows. build.ps1 makes both.
#define _SILENCE_ALL_CXX17_DEPRECATION_WARNINGS
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <locale>
#include <new>
#include <sstream>
#include <stdexcept>
#include <string>

static char* g_out;
static int g_left;

static void say(const char* format, ...) {
    va_list args;
    va_start(args, format);
    int n = vsnprintf(g_out, g_left, format, args);
    va_end(args);
    if (n > 0 && n < g_left) { g_out += n; g_left -= n; }
}
static const char* text(const std::string& s) { return s.c_str(); }
static std::string narrow(const std::wstring& w) {
    std::string s;
    for (wchar_t c : w) { if (c < 128) s += (char)c; else { char b[8]; sprintf(b, "<%04x>", c); s += b; } }
    return s;
}

static void layouts() {
    std::ostringstream o;
    std::istringstream i;
    std::stringstream io;
    say("offsets: ostream->ios %d istream->ios %d iostream->ios %d\n",
        (int)((char*)(std::ios*)&o - (char*)(std::ostream*)&o), (int)((char*)(std::ios*)&i - (char*)(std::istream*)&i),
        (int)((char*)(std::ios*)&io - (char*)(std::iostream*)&io));
    say("sizes: ios %d ostream %d istream %d iostream %d streambuf %d locale %d ctype %d codecvt %d\n",
        (int)sizeof(std::ios), (int)sizeof(std::ostream), (int)sizeof(std::istream), (int)sizeof(std::iostream),
        (int)sizeof(std::streambuf), (int)sizeof(std::locale), (int)sizeof(std::ctype<char>), (int)sizeof(std::codecvt<wchar_t, char, mbstate_t>));
    say("fresh: flags %x precision %d width %d fill '%c' state %d good %d tie %d\n", o.flags(), (int)o.precision(),
        (int)o.width(), o.fill(), o.rdstate(), o.good(), o.tie() != nullptr);
    std::ios none(nullptr);
    say("no buffer: state %d fail %d bad %d\n", none.rdstate(), none.fail(), none.bad());
}

template <class T> static void show(const char* what, std::ios::fmtflags flags, T value, int width = 0, int precision = 6, char fill = ' ') {
    std::ostringstream o;
    o.flags(flags);
    o.width(width);
    o.precision(precision);
    o.fill(fill);
    o << value;
    say("%s [%s] width after %d state %d\n", what, text(o.str()), (int)o.width(), o.rdstate());
}

static void integers() {
    using std::ios;
    show("int", ios::dec, -42);
    show("int hex", ios::hex, -42);
    show("int hex base", ios::hex | ios::showbase | ios::uppercase, 48879);
    show("int oct base", ios::oct | ios::showbase, 511);
    show("int pos", ios::dec | ios::showpos, 7);
    show("int right", ios::dec, -42, 8);
    show("int left", ios::dec | ios::left, -42, 8, 6, '.');
    show("int internal", ios::dec | ios::internal, -42, 8, 6, '0');
    show("hex internal", ios::hex | ios::showbase | ios::internal, 255, 10, 6, '0');
    show("zero hex base", ios::hex | ios::showbase, 0);
    show("short hex", ios::hex, (short)-1);
    show("ushort", ios::dec, (unsigned short)65535);
    show("uint", ios::dec, 4000000000u);
    show("long", ios::dec, -2147483647L - 1);
    show("ulong", ios::dec, 4294967295UL);
    show("int64", ios::dec, -9223372036854775807LL - 1);
    show("uint64", ios::dec, 18446744073709551615ULL);
    show("uint64 hex", ios::hex, 0x123456789abcdefULL);
    show("bool", ios::dec, true);
    show("boolalpha", ios::boolalpha, false, 8);
    show("boolalpha left", ios::boolalpha | ios::left, true, 8, 6, '*');
    show("pointer", ios::dec, (const void*)0x1234abcd);
    show("char", ios::dec, 'x', 4);
    show("text", ios::dec | ios::left, "abc", 6, 6, '-');
}

static void reals() {
    using std::ios;
    const double values[] = { 0.0, 1.0, -1.5, 3.14159265358979, 1e10, 123456789.0, 1e-5, 0.0001, 1.5e300, 2.5, 0.1 };
    for (double v : values) {
        show("general", ios::dec, v);
        show("fixed", ios::fixed, v, 0, 3);
        show("scientific", ios::scientific, v, 0, 2);
    }
    show("precision 0 general", ios::dec, 12345.678, 0, 0);
    show("precision 0 fixed", ios::fixed, 2.5, 0, 0);
    show("precision 15", ios::dec, 0.1, 0, 15);
    show("precision 17", ios::dec, 0.1, 0, 17);
    show("showpoint", ios::showpoint, 3.0);
    show("showpos", ios::showpos | ios::fixed, 3.0, 12, 2, '#');
    show("internal", ios::internal | ios::fixed, -3.25, 10, 2, '0');
    show("upper", ios::scientific | ios::uppercase, 1234.5, 0, 3);
    show("hexfloat", ios::fixed | ios::scientific, 1.5);
    show("float", ios::dec, 0.1f, 0, 9);
    show("infinity", ios::dec, 1e308 * 10);
    show("minus infinity", ios::showpoint, -1e308 * 10, 8);
}

template <class T> static void take(const char* what, const char* input, std::ios::fmtflags flags, const char* format) {
    std::istringstream i(input);
    i.flags(flags);
    T value = (T)77;
    i >> value;
    std::string rest;
    int state = i.rdstate();
    i.clear();
    std::getline(i, rest);
    say("%s '%s' -> ", what, input);
    say(format, value);
    say(" state %d rest '%s'\n", state, text(rest));
}

static void parsing() {
    using std::ios;
    const std::ios::fmtflags ws = ios::skipws | ios::dec;
    take<int>("int", "  123 rest", ws, "%d");
    take<int>("int", "-17", ws, "%d");
    take<int>("int", "+8,1", ws, "%d");
    take<int>("int", "abc", ws, "%d");
    take<int>("int", "", ws, "%d");
    take<int>("int", "-", ws, "%d");
    take<int>("int", "99999999999", ws, "%d");
    take<int>("int", "-99999999999 x", ws, "%d");
    take<int>("int", "0x1F", ws, "%d");
    take<int>("int any base", "0x1F", ios::skipws, "%d");
    take<int>("int any base", "017", ios::skipws, "%d");
    take<int>("int any base", "0x", ios::skipws, "%d");
    take<int>("int hex", "ffz", ios::skipws | ios::hex, "%d");
    take<int>("int no skip", " 5", ios::dec, "%d");
    take<short>("short", "40000", ws, "%d");
    take<short>("short", "-40000", ws, "%d");
    take<unsigned short>("ushort", "70000", ws, "%u");
    take<unsigned short>("ushort", "-1", ws, "%u");
    take<unsigned int>("uint", "4294967295", ws, "%u");
    take<unsigned int>("uint", "-1", ws, "%u");
    take<unsigned int>("uint", "4294967296", ws, "%u");
    take<long>("long", "2147483647", ws, "%ld");
    take<long long>("int64", "-9223372036854775808", ws, "%lld");
    take<long long>("int64", "9223372036854775808", ws, "%lld");
    take<unsigned long long>("uint64", "18446744073709551615", ws, "%llu");
    take<unsigned long long>("uint64", "18446744073709551616", ws, "%llu");
    take<bool>("bool", "1", ws, "%d");
    take<bool>("bool", "2", ws, "%d");
    take<bool>("boolalpha", "true!", ws | ios::boolalpha, "%d");
    take<bool>("boolalpha", "false", ws | ios::boolalpha, "%d");
    take<bool>("boolalpha", "trap", ws | ios::boolalpha, "%d");
    take<double>("double", "3.25e2x", ws, "%.17g");
    take<double>("double", "-.5", ws, "%.17g");
    take<double>("double", "1e", ws, "%.17g");
    take<double>("double", ".", ws, "%.17g");
    take<double>("double", "0", ws, "%.17g");
    take<double>("double", "0.1", ws, "%.17g");
    take<double>("double", "1e400", ws, "%.17g");
    take<double>("double", "0x1.8p1", ws, "%.17g");
    take<double>("double", "123456789012345678901234567890", ws, "%.17g");
    take<double>("double", "00012.500", ws, "%.17g");
    take<float>("float", "0.1", ws, "%.9g");
    take<float>("float", "1e39", ws, "%.9g");
    take<void*>("pointer", "1234abcd", ws, "%p");
    take<char>("char", "  q!", ws, "%c");
}

static void extraction() {
    std::istringstream i("alpha beta\n\n  gamma;delta\nlast");
    char buffer[16];
    std::string word;
    i >> word;
    say("word '%s' state %d\n", text(word), i.rdstate());
    i.get(buffer, sizeof buffer);
    say("get '%s' count %d state %d\n", buffer, (int)i.gcount(), i.rdstate());
    i.get(buffer, sizeof buffer);
    say("get at the delimiter '%s' count %d state %d\n", buffer, (int)i.gcount(), i.rdstate());
    i.clear();
    i.ignore();
    i.getline(buffer, sizeof buffer);
    say("empty line '%s' count %d state %d\n", buffer, (int)i.gcount(), i.rdstate());
    i.getline(buffer, sizeof buffer, ';');
    say("getline ';' '%s' count %d state %d\n", buffer, (int)i.gcount(), i.rdstate());
    i.getline(buffer, 3);
    say("getline too long '%s' count %d state %d\n", buffer, (int)i.gcount(), i.rdstate());
    i.clear();
    say("peek '%c' state %d\n", (char)i.peek(), i.rdstate());
    char c = '?';
    i.get(c);
    i.unget();
    i.putback(buffer[1]);
    say("unget and putback state %d then '%c'\n", i.rdstate(), (char)i.get());
    i.ignore(100, '\n');
    say("ignored %d state %d\n", (int)i.gcount(), i.rdstate());
    say("readsome %d ", (int)i.readsome(buffer, 2));
    buffer[2] = 0;
    say("'%s' state %d\n", buffer, i.rdstate());
    i.read(buffer, 10);
    say("read %d '%.2s' state %d\n", (int)i.gcount(), buffer, i.rdstate());
    say("after the end get %d state %d\n", i.get(), i.rdstate());
    i.clear();
    i.seekg(6);
    i >> word;
    say("seekg(6) '%s' tellg %d\n", text(word), (int)i.tellg());
    i.seekg(-4, std::ios::end);
    std::getline(i, word);
    say("seekg(-4, end) '%s' state %d tellg %d\n", text(word), i.rdstate(), (int)i.tellg());
    std::istringstream j(" \t\n ");
    (void)(j >> std::ws);
    say("ws to the end state %d\n", j.rdstate());
    std::istringstream k("copy me\nrest");
    std::ostringstream o;
    k.get(*o.rdbuf());
    say("get into a buffer '%s' count %d state %d\n", text(o.str()), (int)k.gcount(), k.rdstate());
    k >> o.rdbuf();
    say("extract into a buffer '%s' count %d state %d\n", text(o.str()), (int)k.gcount(), k.rdstate());
    std::ostringstream p;
    std::istringstream q("inserted buffer");
    p << q.rdbuf();
    say("insert a buffer '%s' state %d\n", text(p.str()), p.rdstate());
    p << (std::streambuf*)nullptr;
    say("insert no buffer state %d\n", p.rdstate());
    std::stringstream both;
    both << 12 << ' ' << 3.5 << ' ' << "text";
    int n = 0; double d = 0;
    both >> n >> d >> word;
    say("both ways %d %g '%s' state %d\n", n, d, text(word), both.rdstate());
}

static void manipulators() {
    std::ostringstream o;
    o << std::setw(6) << std::setfill('0') << 42 << '|' << std::hex << std::showbase << 255 << '|' << std::dec << std::noshowbase
      << std::setprecision(3) << std::fixed << 2.0 / 3 << '|' << std::setbase(8) << 64 << '|' << std::setiosflags(std::ios::uppercase | std::ios::hex)
      << std::resetiosflags(std::ios::oct) << 0xabc << std::endl << std::ends << std::flush;
    std::string s = o.str();
    say("manipulators '%.*s' length %d last %d\n", (int)s.find('\n'), s.c_str(), (int)s.size(), s[s.size() - 1]);
    std::ostringstream t;
    t.copyfmt(o);
    t << 0x1f;
    say("copyfmt '%s' flags %x fill '%c'\n", text(t.str()), t.flags(), t.fill());
    const int slot = std::ios_base::xalloc();
    o.iword(slot) = 5;
    o.pword(slot) = &o;
    t.copyfmt(o);
    say("iword %ld pword %d other slot %ld\n", t.iword(slot), t.pword(slot) == &o, t.iword(slot + 1));
    std::ostringstream moved(std::move(o));
    say("moved '%.6s' iword %ld\n", text(moved.str()), moved.iword(slot));
    std::ostringstream left, right;
    left << "left"; right << "right" << std::hex;
    left.swap(right);
    left << 16; right << 16;
    say("swapped '%s' '%s'\n", text(left.str()), text(right.str()));
}

static int g_events[3];
static void on_event(std::ios_base::event e, std::ios_base& s, int index) { g_events[e] += index; s.width(1); }
static void events() {
    {
        std::ostringstream a, b;
        a.register_callback(on_event, 10);
        a.imbue(std::locale::classic());
        b.copyfmt(a);
        say("callbacks imbue %d copyfmt %d width %d\n", g_events[1], g_events[2], (int)b.width());
    }
    say("callbacks erase %d\n", g_events[0]);
}

struct Dots : std::numpunct<char> {
    char do_decimal_point() const override { return ','; }
    char do_thousands_sep() const override { return '.'; }
    std::string do_grouping() const override { return "\3"; }
    std::string do_truename() const override { return "a rather long word for true"; }
    std::string do_falsename() const override { return "nein"; }
};
struct Loud : std::ctype<char> {
    char do_toupper(char c) const override { return c == '!' ? '1' : std::ctype<char>::do_toupper(c); }
    char do_widen(char c) const override { return c == ' ' ? '_' : c; }
};

static void locales() {
    std::locale classic = std::locale::classic(), global;
    say("classic '%s' equal %d\n", text(classic.name()), classic == global);
    std::locale dots(classic, new Dots);
    say("named '%s' equal %d has %d\n", text(dots.name()), dots == classic, std::has_facet<std::numpunct<char>>(dots));
    std::ostringstream o;
    o.imbue(dots);
    o << 1234567 << ' ' << -999 << ' ' << 12345.75 << ' ' << std::boolalpha << true << ' ' << false << ' ' << std::hex << 0x123456;
    say("grouped '%s'\n", text(o.str()));
    for (const char* input : { "1.234.567 x", "12.34", "1234567", ".5", "1..2", "nein", "a rather long word for true" }) {
        std::istringstream i(input);
        i.imbue(dots);
        int n = -1;
        i >> n;
        std::istringstream j(input);
        j.imbue(dots);
        bool b = false;
        j >> std::boolalpha >> b;
        say("grouped input '%s' -> %d state %d bool %d state %d\n", input, n, i.rdstate(), b, j.rdstate());
    }
    std::istringstream r("1.234,5");
    r.imbue(dots);
    double d = 0;
    r >> d;
    say("grouped real %g state %d\n", d, r.rdstate());
    const std::ctype<char>& c = std::use_facet<std::ctype<char>>(classic);
    char word[] = "MiXed 42!";
    c.tolower(word, word + 5);
    say("tolower '%s' toupper %c is(alpha) %d%d is(space) %d%d scan %d\n", word, c.toupper('z'), c.is(c.alpha, 'a'), c.is(c.alpha, '1'),
        c.is(c.space, '\t'), c.is(c.space, 'x'), (int)(c.scan_is(c.digit, word, word + 9) - word));
    std::locale loud(classic, new Loud);
    const std::ctype<char>& l = std::use_facet<std::ctype<char>>(loud);
    say("own ctype %c%c", l.toupper('!'), l.toupper('b'));
    std::ios s(nullptr);
    s.imbue(loud);
    say(" widen '%c' narrow '%c'\n", s.widen(' '), s.narrow('x', '?'));
    const std::ctype<wchar_t>& w = std::use_facet<std::ctype<wchar_t>>(classic);
    say("wide widen %x %x narrow %c%c upper %x is %d%d\n", w.widen('A'), w.widen('\xe9'), w.narrow(L'B', '?'), w.narrow(L'\x416', '?'),
        w.toupper(L'q'), w.is(w.alpha, L'x'), w.is(w.digit, L'x'));
    typedef std::codecvt<wchar_t, char, mbstate_t> Wide;
    const Wide& v = std::use_facet<Wide>(classic);
    mbstate_t state = {};
    const char* from = "ab\xe9"; const char* next = nullptr;
    wchar_t to[4] = {}; wchar_t* end = nullptr;
    int result = v.in(state, from, from + 3, next, to, to + 2, end);
    say("codecvt in %d read %d wrote %d: %x %x\n", result, (int)(next - from), (int)(end - to), to[0], to[1]);
    char bytes[4] = {}; char* stop = nullptr; const wchar_t* read = nullptr;
    const wchar_t source[] = L"xy\x416";
    result = v.out(state, source, source + 3, read, bytes, bytes + 4, stop);
    say("codecvt out %d read %d wrote %d '%.2s'\n", result, (int)(read - source), (int)(stop - bytes), bytes);
    say("codecvt noconv %d encoding %d max %d length %d\n", v.always_noconv(), v.encoding(), v.max_length(), v.length(state, from, from + 3, 2));
    const std::codecvt<char, char, mbstate_t>& n = std::use_facet<std::codecvt<char, char, mbstate_t>>(classic);
    char copy[4]; char* copied = nullptr;
    say("codecvt char noconv %d in %d unshift %d\n", n.always_noconv(), n.in(state, from, from + 3, next, copy, copy + 4, copied), n.unshift(state, copy, copy + 4, copied));
    std::locale old = std::locale::global(dots);
    { std::ostringstream g; g << 12345; say("global '%s' before '%s'\n", text(g.str()), text(old.name())); }
    std::locale::global(classic);
    try { std::locale bad("no such locale"); say("no such locale: made\n"); }
    catch (const std::runtime_error& e) { say("no such locale: %s\n", e.what()); }
}

static void files(const char* path) {
    {
        std::ofstream f(path, std::ios::binary);
        say("open %d state %d\n", f.is_open(), f.rdstate());
        f << "first line\n" << 12345 << '\n';
        f.write("\0\1\2\3", 4);
        f.put('Z');
        say("tellp %d state %d\n", (int)f.tellp(), f.rdstate());
        f.seekp(0);
        f << 'F';
        f.seekp(0, std::ios::end);
        f << "end";
    }
    {
        std::ifstream f(path, std::ios::binary);
        std::string line;
        std::getline(f, line);
        int n = 0;
        f >> n;
        say("line '%s' number %d at %d\n", text(line), n, (int)f.tellg());
        char b[8] = {};
        f.read(b, 6);
        say("bytes %d %d %d %d %d '%c' count %d\n", b[0], b[1], b[2], b[3], b[4], b[5], (int)f.gcount());
        f.read(b, 8);
        say("tail '%.3s' count %d state %d\n", b, (int)f.gcount(), f.rdstate());
        f.clear();
        f.seekg(-3, std::ios::end);
        say("tellg %d peek '%c'\n", (int)f.tellg(), (char)f.peek());
        f.seekg(0, std::ios::beg);
        f.get();
        f.unget();
        f.putback('x');
        say("putback before the start state %d\n", f.rdstate());
    }
    {
        std::ofstream f(path, std::ios::binary | std::ios::app);
        f << "+more";
    }
    {
        std::fstream f(path, std::ios::binary | std::ios::in | std::ios::out | std::ios::ate);
        say("size %d", (int)f.tellg());
        f.seekp(2);
        f << "@@";
        f.seekg(0);
        std::string word;
        f >> word;
        say(" word '%s' state %d\n", text(word), f.rdstate());
    }
    {
        std::ifstream f("Z:\\no\\such\\file");
        int n = 5;
        f >> n;
        say("missing file open %d state %d value %d\n", f.is_open(), f.rdstate(), n);
    }
    {
        std::ofstream f(path);
        f << "a\nb\n";
        f.close();
        f << "x";
        say("closed state %d\n", f.rdstate());
        std::ifstream t(path);
        std::string all((std::istreambuf_iterator<char>(t)), std::istreambuf_iterator<char>());
        t.close();
        std::ifstream u(path, std::ios::binary | std::ios::ate);
        say("text mode %d characters, %d bytes\n", (int)all.size(), (int)u.tellg());
    }
    {
        std::wofstream f(path, std::ios::binary);
        f << L"wide " << 42 << L'\x416';
        say("wide file state %d\n", f.rdstate());
        f.close();
        std::wifstream g(path, std::ios::binary);
        std::wstring word; int n = 0;
        g >> word >> n;
        say("wide read '%s' %d state %d\n", text(narrow(word)), n, g.rdstate());
    }
}

static void wide() {
    std::wostringstream o;
    o << L"n=" << std::setw(5) << std::setfill(L'*') << 42 << L' ' << 1.5 << ' ' << "narrow" << L' ' << std::boolalpha << true;
    say("wide '%s'\n", text(narrow(o.str())));
    std::wistringstream i(L" 12 3.5 w\xe9x");
    int n = 0; double d = 0; std::wstring w;
    i >> n >> d >> w;
    say("wide input %d %g '%s' state %d get %x\n", n, d, text(narrow(w)), i.rdstate(), i.get());
}

static void exceptions() {
    std::istringstream i("x");
    i.exceptions(std::ios::failbit | std::ios::badbit);
    try { int n; i >> n; say("no exception\n"); }
    catch (const std::ios_base::failure& e) { say("failure '%s' code %d state %d\n", e.what(), e.code().value(), i.rdstate()); }
    try { i.exceptions(std::ios::failbit); say("no exception\n"); }
    catch (const std::exception& e) { say("exception '%s'\n", e.what()); }
    try { std::string s("abc"); s.at(9); say("no exception\n"); }
    catch (const std::out_of_range& e) { say("out_of_range '%s'\n", e.what()); }
    try { std::string s("abc"); s.resize(0xfffffff0u); say("no exception\n"); }
    catch (const std::length_error& e) { say("length_error '%s'\n", e.what()); }
    say("uncaught %d %d\n", std::uncaught_exception(), std::uncaught_exceptions());
}

struct Counting : std::streambuf {
    int locks = 0, unlocks = 0, syncs = 0;
    std::string got;
    void _Lock() override { locks++; }
    void _Unlock() override { unlocks++; }
    int sync() override { return ++syncs > 1 ? -1 : 0; }
    int_type overflow(int_type c) override { if (c == '#') return traits_type::eof(); got += (char)c; return c; }
};
static void own_buffer() {
    Counting b;
    std::ostream o(&b), other(&b);
    o << 42 << "ab";
    say("own buffer '%s' locks %d %d\n", text(b.got), b.locks, b.unlocks);
    o.flush();
    say("sync %d state %d", b.syncs, o.rdstate());
    o.flush();
    say(" again %d state %d\n", b.syncs, o.rdstate());
    o.clear();
    o << "cd#ef" << 7;
    say("refused at '#': '%s' state %d\n", text(b.got), o.rdstate());
    o.clear();
    b.syncs = 0;
    other.setf(std::ios::unitbuf);
    other << 'u';
    say("unitbuf syncs %d\n", b.syncs);
    std::istream in(&b);
    in.tie(&other);
    in.peek();
    say("tied syncs %d in state %d locks %d %d\n", b.syncs, in.rdstate(), b.locks, b.unlocks);
    std::streambuf* old = in.rdbuf(std::cout.rdbuf());
    say("rdbuf %d cout %d %d tie %d cerr unitbuf %d\n", old == &b, std::cout.good(), std::cout.rdbuf() != nullptr, std::cin.tie() == &std::cout,
        (std::cerr.flags() & std::ios::unitbuf) != 0);
    in.rdbuf(nullptr);
}

extern "C" __declspec(dllexport) int __cdecl conform(char* out, int size, const char* path) {
    g_out = out;
    g_left = size;
    layouts();
    integers();
    reals();
    parsing();
    extraction();
    manipulators();
    events();
    locales();
    files(path);
    wide();
    exceptions();
    own_buffer();
    return (int)(g_out - out);
}
