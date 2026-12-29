// The exception classes of the C runtime as a program sees them: imported from MSVCR100.dll in
// `std` and from MSVCRT.dll in the global namespace. The headers of today's compiler have the
// classes inline, so the declarations are here. build.ps1 makes the DLL.
#define IMPORT __declspec(dllimport)

class type_info {
public:
    IMPORT virtual ~type_info();
    IMPORT bool operator==(const type_info&) const;
    IMPORT bool operator!=(const type_info&) const;
    IMPORT int before(const type_info&) const;
    IMPORT const char* raw_name() const;
    IMPORT const char* name() const;
private:
    void* data;
    char decorated[1];
};

#define EXCEPTION_CLASSES                                                                                             \
    class IMPORT exception {                                                                                          \
    public:                                                                                                           \
        exception();                                                                                                  \
        exception(const char* const&);                                                                                \
        exception(const char* const&, int);                                                                           \
        exception(const exception&);                                                                                  \
        exception& operator=(const exception&);                                                                       \
        virtual ~exception();                                                                                         \
        virtual const char* what() const;                                                                             \
    private:                                                                                                          \
        const char* text;                                                                                             \
        int owned;                                                                                                    \
    };                                                                                                                \
    class IMPORT bad_cast : public exception {                                                                        \
    public:                                                                                                           \
        bad_cast(const char* = "bad cast");                                                                           \
        bad_cast(const bad_cast&);                                                                                    \
        bad_cast& operator=(const bad_cast&);                                                                         \
        virtual ~bad_cast();                                                                                          \
    };                                                                                                                \
    class IMPORT bad_typeid : public exception {                                                                      \
    public:                                                                                                           \
        bad_typeid(const char* = "bad typeid");                                                                       \
        bad_typeid(const bad_typeid&);                                                                                \
        virtual ~bad_typeid();                                                                                        \
    };                                                                                                                \
    class IMPORT __non_rtti_object : public bad_typeid {                                                              \
    public:                                                                                                           \
        __non_rtti_object(const char*);                                                                               \
        __non_rtti_object(const __non_rtti_object&);                                                                  \
        virtual ~__non_rtti_object();                                                                                 \
    };

EXCEPTION_CLASSES
namespace std {
using ::type_info;
EXCEPTION_CLASSES
}

static char* g_out;
static void say(const char* text) { while (*text) *g_out++ = *text++; *g_out = 0; }
static void line(const char* what, const char* text) { say(what); say(": "); say(text); say("\n"); }

struct Base { virtual ~Base() {} virtual int id() { return 1; } };
struct Other : Base { int id() override { return 2; } };
struct Derived : Base { int id() override { return 3; } };

/** What a failed cast to a reference throws, by the handler that takes it. */
template <class Handler> static void castFails(const char* handler, Base& object) {
    try { say(dynamic_cast<Derived&>(object).id() == 3 ? "cast " : "wrong "); } catch (const Handler& e) { line(handler, e.what()); }
}
template <class Handler> static void typeidFails(const char* handler, Base* object) {
    try { say(typeid(*object).name()); say("\n"); } catch (const Handler& e) { line(handler, e.what()); }
}

class Mine : public std::exception {
public:
    explicit Mine(const char* text) : std::exception(text) {}
    const char* what() const override { return "mine"; }
};

#define EXPORT extern "C" __declspec(dllexport) void __cdecl

EXPORT casts(char* out) {
    g_out = out;
    Base base;
    Derived derived;
    castFails<std::bad_cast>("std::bad_cast", base);
    castFails<std::exception>("std::exception", base);
    castFails<bad_cast>("bad_cast", base);
    castFails<exception>("exception", base);
    castFails<std::exception>("no exception", derived);
    say("\n");
    // A handler of another class lets it pass, and one by value gets a copy.
    try {
        try { castFails<std::bad_typeid>("wrong handler", base); } catch (std::bad_typeid&) { say("wrong handler\n"); }
    } catch (std::bad_cast e) { line("by value", e.what()); }
    try { castFails<Mine>("wrong handler", base); } catch (std::exception& e) {
        line("type", typeid(e).name());
        line("is a bad_cast", dynamic_cast<std::bad_cast*>(&e) ? "yes" : "no");
        line("is a bad_typeid", dynamic_cast<std::bad_typeid*>(&e) ? "yes" : "no");
        line("equal", typeid(e) == typeid(std::bad_cast) ? "yes" : "no");
        line("unequal", typeid(e) != typeid(std::bad_cast) ? "yes" : "no");
    }
}

EXPORT types(char* out, void* withoutRtti, void* nullType) {
    g_out = out;
    Other other;
    typeidFails<std::exception>("no exception", &other);
    typeidFails<std::bad_typeid>("std::bad_typeid", nullptr);
    typeidFails<bad_typeid>("bad_typeid", nullptr);
    typeidFails<exception>("exception", nullptr);
    typeidFails<std::__non_rtti_object>("std::__non_rtti_object", (Base*)withoutRtti);
    typeidFails<__non_rtti_object>("__non_rtti_object", (Base*)withoutRtti);
    typeidFails<std::bad_typeid>("std::bad_typeid", (Base*)nullType);
    castFails<std::bad_typeid>("cast without RTTI", *(Base*)withoutRtti);
    line("before", typeid(Base).before(typeid(Other)) ? "yes" : "no");
    line("before", typeid(Other).before(typeid(Base)) ? "yes" : "no");
    line("before itself", typeid(Base).before(typeid(Base)) ? "yes" : "no");
    line("raw", typeid(Base).raw_name());
}

/** The program throws, with throw tables of its own that lead to the imported functions. */
EXPORT throws(char* out) {
    g_out = out;
    try { throw std::bad_cast("thrown here"); } catch (const std::exception& e) { line("std::exception", e.what()); }
    try { throw bad_typeid(); } catch (const exception& e) { line("exception", e.what()); }
    try { throw Mine("text"); } catch (const std::exception& e) {
        line("derived", e.what());
        std::exception base = e;
        line("sliced", base.what());
    }
    try { throw std::__non_rtti_object("text"); } catch (const std::bad_typeid& e) { line("std::bad_typeid", e.what()); }
}

EXPORT objects(char* out) {
    g_out = out;
    char text[] = "changes";
    const char* constant = text;
    std::exception none, copied(constant), pointing(constant, 1);
    text[0] = 'C';
    line("none", none.what());
    line("copied", copied.what());
    line("pointing", pointing.what());
    std::exception copyOfOwner(copied), copyOfPointer(pointing);
    text[1] = 'H';
    line("copy of an owner", copyOfOwner.what());
    line("copy of a pointer", copyOfPointer.what());
    copyOfOwner = pointing;
    copyOfPointer = copied;
    copied = copied;
    line("assigned", copyOfOwner.what());
    line("assigned", copyOfPointer.what());
    line("assigned to itself", copied.what());
    copyOfPointer = none;
    line("assigned", copyOfPointer.what());
    std::bad_cast cast, other("other");
    cast = other;
    line("class after an assignment", typeid(*(std::exception*)&cast).name());
    line("text after an assignment", cast.what());
    std::exception* heap = new std::bad_cast(other);
    line("on the heap", heap->what());
    delete heap;
}
