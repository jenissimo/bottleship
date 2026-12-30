/**
 * The fixed functions as programs in the assembly language of GL_ARB_vertex_program and
 * GL_ARB_fragment_program. The words of a key say what they compute; the values they compute with
 * are `state.*` parameters, so one text serves every draw with the same switches.
 */

/** Tiny, but its inverse square root is still a number: a vector of length 0 stays 0. */
const SMALLEST = "{1e-20}.x";

// ---- Vertices

/** From GENERATION on one word for every set of texture coordinates: a Generation of three bits each for s, t, r and q. */
export const enum VertexWord { FLAGS = 0, LIGHTS, GENERATION }

/** The lowest eight bits are the sets of texture coordinates that the fragments read. */
export const enum VertexFlag {
    COLOR = 1 << 8, SECONDARY_COLOR = 1 << 9, FOG = 1 << 10,
    /** The fog coordinate is the one of the vertex and not its depth. */
    FOG_COORDINATE = 1 << 11,
    LIGHTING = 1 << 12, TWO_SIDED = 1 << 13, LOCAL_VIEWER = 1 << 14, SEPARATE_SPECULAR = 1 << 15, UNIT_NORMALS = 1 << 16,
}
/** Where the material colour that follows the colour of the vertex is, for each side a Tracking. */
export const FRONT_TRACKING_SHIFT = 17;
export const BACK_TRACKING_SHIFT = 20;
export const enum Tracking { NONE = 0, AMBIENT, DIFFUSE, AMBIENT_AND_DIFFUSE, SPECULAR, EMISSION }

/** Bits of the word LIGHTS: the lights that are on, those at a place and not at a direction, and the spotlights. */
export const POSITIONAL_SHIFT = 8;
export const SPOT_SHIFT = 16;

export const enum Generation { NONE = 0, OBJECT, EYE, SPHERE, REFLECTION, NORMAL }

const AXES = ["x", "y", "z", "w"] as const;
const COORDINATES = ["s", "t", "r", "q"] as const;

class VertexText {
    private readonly lines: string[] = [];
    private readonly computed = new Set<string>();

    constructor(private readonly key: Int32Array) {}

    text(): string {
        const flags = this.key[VertexWord.FLAGS];
        if (flags & (VertexFlag.COLOR | VertexFlag.SECONDARY_COLOR)) {
            if (flags & VertexFlag.LIGHTING) this.lighting(flags);
            else {
                if (flags & VertexFlag.COLOR) this.add("MOV result.color, vertex.color;");
                if (flags & VertexFlag.SECONDARY_COLOR) this.add("MOV result.color.secondary, vertex.color.secondary;");
            }
        }
        for (let set = 0; set < 8; set++) if (flags >> set & 1) this.coordinates(set, this.key[VertexWord.GENERATION + set]);
        if (flags & VertexFlag.FOG) this.fog((flags & VertexFlag.FOG_COORDINATE) !== 0);
        return [
            "!!ARBvp1.0", "OPTION ARB_position_invariant;",
            "TEMP eye, place, view, mirror, sphere, normal, light, middle, side, fade, part, ambient, diffuse, specular, front, frontGloss, back, backGloss, made;",
            ...this.lines, "END",
        ].join("\n");
    }

    private add(...lines: string[]): void { this.lines.push(...lines); }

    /** Four rows of a matrix, or three, times a vector. */
    private multiply(target: string, matrix: string, vector: string, rows: 3 | 4): void {
        for (let row = 0; row < rows; row++) this.add(`DP${rows} ${target}.${AXES[row]}, ${matrix}.row[${row}], ${vector};`);
    }

    private normalize(name: string): void {
        this.add(`DP3 ${name}.w, ${name}, ${name};`, `MAX ${name}.w, ${name}.w, ${SMALLEST};`, `RSQ ${name}.w, ${name}.w;`, `MUL ${name}.xyz, ${name}, ${name}.w;`);
    }

    // ---- what several parts read, computed at its first use

    private once(name: string, compute: () => void): string {
        if (!this.computed.has(name)) {
            this.computed.add(name);
            compute();
        }
        return name;
    }

    private eye(): string {
        return this.once("eye", () => this.multiply("eye", "state.matrix.modelview", "vertex.position", 4));
    }

    /** The vertex in eye space, without w. */
    private place(): string {
        const eye = this.eye();
        return this.once("place", () => this.add(`RCP place.w, ${eye}.w;`, `MUL place.xyz, ${eye}, place.w;`));
    }

    /** The direction from the eye to the vertex. */
    private view(): string {
        const eye = this.eye();
        return this.once("view", () => {
            this.add(`MOV view, ${eye};`);
            this.normalize("view");
        });
    }

    private normal(): string {
        return this.once("normal", () => {
            this.multiply("normal", "state.matrix.modelview.invtrans", "vertex.normal", 3);
            if (this.key[VertexWord.FLAGS] & VertexFlag.UNIT_NORMALS) this.normalize("normal");
        });
    }

    /** The view direction, mirrored at the surface. */
    private mirror(): string {
        const view = this.view(), normal = this.normal();
        return this.once("mirror", () => this.add(`DP3 mirror.w, ${normal}, ${view};`, "ADD mirror.w, mirror.w, mirror.w;", `MAD mirror.xyz, -${normal}, mirror.w, ${view};`));
    }

    // ---- texture coordinates and fog

    private sphere(): string {
        const mirror = this.mirror();
        return this.once("sphere", () => this.add(
            `ADD sphere.xyz, ${mirror}, {0, 0, 1};`, "DP3 sphere.w, sphere, sphere;", `MAX sphere.w, sphere.w, ${SMALLEST};`, "RSQ sphere.w, sphere.w;",
            `MUL sphere.w, sphere.w, {0.5}.x;`, `MAD sphere.xy, ${mirror}, sphere.w, {0.5}.x;`,
        ));
    }

    private generated(set: number, at: number, generation: Generation): void {
        const target = `made.${AXES[at]}`;
        switch (generation) {
            case Generation.OBJECT: this.add(`DP4 ${target}, state.texgen[${set}].object.${COORDINATES[at]}, vertex.position;`); return;
            case Generation.EYE: {
                const eye = this.eye();
                this.add(`DP4 ${target}, state.texgen[${set}].eye.${COORDINATES[at]}, ${eye};`);
                return;
            }
        }
        const source = generation === Generation.SPHERE ? this.sphere() : generation === Generation.REFLECTION ? this.mirror() : this.normal();
        this.add(`MOV ${target}, ${source}.${AXES[at]};`);
    }

    private coordinates(set: number, generation: number): void {
        const kinds = COORDINATES.map((_, at) => generation >> at * 3 & 7);
        const given = `vertex.texcoord[${set}]`;
        if (kinds.some(kind => kind !== Generation.NONE)) {
            if (kinds.includes(Generation.NONE)) this.add(`MOV made, ${given};`);
            kinds.forEach((kind, at) => { if (kind !== Generation.NONE) this.generated(set, at, kind); });
        }
        this.multiply(`result.texcoord[${set}]`, `state.matrix.texture[${set}]`, generation ? "made" : given, 4);
    }

    private fog(isGiven: boolean): void {
        if (isGiven) this.add("MOV result.fogcoord.x, vertex.fogcoord.x;");
        else this.add(`ABS result.fogcoord.x, ${this.eye()}.z;`);
    }

    // ---- lighting

    private lighting(flags: number): void {
        const faces = flags & VertexFlag.TWO_SIDED ? ["front", "back"] as const : ["front"] as const;
        const tracking = { front: flags >> FRONT_TRACKING_SHIFT & 7, back: flags >> BACK_TRACKING_SHIFT & 7 };
        for (const face of faces) this.unlit(face, tracking[face]);
        for (let light = 0; light < 8; light++) if (this.key[VertexWord.LIGHTS] >> light & 1) this.light(light, flags, faces, tracking);
        const separate = (flags & VertexFlag.SEPARATE_SPECULAR) !== 0;
        for (const face of faces) {
            const followsDiffuse = tracking[face] === Tracking.DIFFUSE || tracking[face] === Tracking.AMBIENT_AND_DIFFUSE;
            this.add(`MOV ${face}.w, ${followsDiffuse ? "vertex.color" : `state.material.${face}.diffuse`}.w;`);
            if (!separate) this.add(`ADD ${face}.xyz, ${face}, ${face}Gloss;`);
            if (flags & VertexFlag.COLOR) this.add(`MOV result.color.${face}.primary, ${face};`);
            if (flags & VertexFlag.SECONDARY_COLOR) this.add(`MOV result.color.${face}.secondary, ${separate ? `${face}Gloss` : "{0, 0, 0, 0}"};`);
        }
    }

    /** What a side has without any light, and nothing as its highlight. */
    private unlit(face: "front" | "back", tracking: Tracking): void {
        if (tracking === Tracking.AMBIENT || tracking === Tracking.AMBIENT_AND_DIFFUSE) {
            this.add(`MUL ${face}, vertex.color, state.lightmodel.ambient;`, `ADD ${face}, ${face}, state.material.${face}.emission;`);
        } else if (tracking === Tracking.EMISSION) {
            this.add(`MOV ${face}, state.material.${face}.ambient;`, `MAD ${face}, ${face}, state.lightmodel.ambient, vertex.color;`);
        } else this.add(`MOV ${face}, state.lightmodel.${face}.scenecolor;`);
        this.add(`MOV ${face}Gloss, {0, 0, 0, 0};`);
    }

    private light(index: number, flags: number, faces: readonly ("front" | "back")[], tracking: Readonly<Record<"front" | "back", Tracking>>): void {
        const lights = this.key[VertexWord.LIGHTS], source = `state.light[${index}]`;
        const isPositional = (lights >> POSITIONAL_SHIFT + index & 1) !== 0, isSpot = (lights >> SPOT_SHIFT + index & 1) !== 0;
        const normal = this.normal();
        if (isPositional) {
            const place = this.place();
            this.add(
                `RCP side.w, ${source}.position.w;`, `MAD light.xyz, ${source}.position, side.w, -${place};`,
                "DP3 light.w, light, light;", `MAX light.w, light.w, ${SMALLEST};`, "RSQ side.x, light.w;", "MUL light.xyz, light, side.x;",
                // One, the distance and its square.
                "DST side, light.w, side.x;", `DP3 side.x, side, ${source}.attenuation;`, `MAX side.x, side.x, ${SMALLEST};`, "RCP fade.x, side.x;",
            );
        } else {
            this.add(`MOV light, ${source}.position;`);
            this.normalize("light");
            this.add("MOV fade.x, {1}.x;");
        }
        if (isSpot) this.add(
            `DP3 side.w, ${source}.spot.direction, ${source}.spot.direction;`, `MAX side.w, side.w, ${SMALLEST};`, "RSQ side.w, side.w;",
            `DP3 side.y, -light, ${source}.spot.direction;`, "MUL side.y, side.y, side.w;", `SGE side.z, side.y, ${source}.spot.direction.w;`, "MUL fade.x, fade.x, side.z;",
            // LIT raises y to the power of w where x is positive.
            "MOV side.x, {1}.x;", `MOV side.w, ${source}.attenuation.w;`, "LIT side, side;", "MUL fade.x, fade.x, side.z;",
        );

        let middle = `${source}.half`;
        if (isPositional || flags & VertexFlag.LOCAL_VIEWER) {
            const toEye = flags & VertexFlag.LOCAL_VIEWER ? `-${this.view()}` : "{0, 0, 1}";
            this.add(`ADD middle.xyz, light, ${toEye};`);
            this.normalize("middle");
            middle = "middle";
        }
        this.add(`DP3 part.x, ${normal}, light;`, `DP3 part.y, ${normal}, ${middle};`);
        for (const face of faces) {
            this.add(`MOV side, ${face === "front" ? "" : "-"}part.xyyy;`, `MOV side.w, state.material.${face}.shininess.x;`, "LIT side, side;");
            const kind = tracking[face], both = kind === Tracking.AMBIENT_AND_DIFFUSE;
            this.product("ambient", index, face, both || kind === Tracking.AMBIENT);
            this.product("diffuse", index, face, both || kind === Tracking.DIFFUSE);
            this.product("specular", index, face, kind === Tracking.SPECULAR);
            this.add(
                "MAD ambient.xyz, diffuse, side.y, ambient;", `MAD ${face}.xyz, ambient, fade.x, ${face};`,
                "MUL specular.xyz, specular, side.z;", `MAD ${face}Gloss.xyz, specular, fade.x, ${face}Gloss;`,
            );
        }
    }

    /** A colour of a light times the one of the material, which may be the colour of the vertex. */
    private product(color: "ambient" | "diffuse" | "specular", light: number, face: string, followsVertex: boolean): void {
        this.add(followsVertex ? `MUL ${color}, vertex.color, state.light[${light}].${color};` : `MOV ${color}, state.lightprod[${light}].${face}.${color};`);
    }
}

export const fixedVertexText = (key: Int32Array): string => new VertexText(key).text();

// ---- Fragments

/** The word FLAGS, then UNIT_WORDS for every texture unit. */
export const enum FragmentWord { FLAGS = 0, UNITS }
export const UNIT_WORDS = 3;
export const enum UnitWord { TEXTURE = 0, COMBINE_RGB, COMBINE_ALPHA }

/** The lowest two bits are a FogMode. */
export const enum FogMode { NONE = 0, LINEAR, EXP, EXP2 }
export const COLOR_SUM = 4;

/** Bits of the word TEXTURE: the target of an enabled texture plus one, which of its components it has, and the function. */
export const TARGET_MASK = 7;
/** In place of the target: a flat depth texture that compares. */
export const SHADOW_TARGET = 5;
export const enum Texel { HAS_RGB = 1 << 3, HAS_ALPHA = 1 << 4, IS_INTENSITY = 1 << 5 }
export const ENVIRONMENT_SHIFT = 6;
export const enum Environment { MODULATE = 0, REPLACE, DECAL, BLEND, ADD, COMBINE }

/**
 * Bits of the words of GL_COMBINE: a function, the logarithm of the scale, and for each of the three
 * arguments the source and what is taken of it.
 */
export const enum Combine { MODULATE = 0, REPLACE, ADD, ADD_SIGNED, INTERPOLATE, SUBTRACT, DOT3_RGB, DOT3_RGBA }
export const COMBINE_SCALE_SHIFT = 3;
export const COMBINE_ARGUMENTS_SHIFT = 5;
export const COMBINE_ARGUMENT_BITS = 6;
/** From TEXTURE0 on the texture of a certain unit. */
export const enum CombineSource { TEXTURE = 0, CONSTANT, PRIMARY_COLOR, PREVIOUS, TEXTURE0 }
/** Added to the source of an argument. */
export const enum CombineOperand { ALPHA = 1 << 4, INVERTED = 1 << 5 }

/** By TextureTarget, and the last one for SHADOW_TARGET. */
const TARGETS = ["2D", "CUBE", "1D", "3D", "SHADOW2D"];

class FragmentText {
    private readonly lines: string[] = [];
    /** What the units made so far. */
    private previous = "fragment.color";

    constructor(private readonly key: Int32Array) {}

    text(): string {
        const { key, lines } = this, flags = key[FragmentWord.FLAGS], fog = flags & 3;
        const units = Array.from({ length: (key.length - FragmentWord.UNITS) / UNIT_WORDS }, (_, unit) => unit).filter(unit => this.word(unit, UnitWord.TEXTURE));
        const targets = units.map(unit => TARGETS[(this.word(unit, UnitWord.TEXTURE) & TARGET_MASK) - 1]);
        for (const [i, unit] of units.entries()) {
            const target = targets[i];
            lines.push(`${target === "CUBE" ? "TEX" : "TXP"} texel${unit}, fragment.texcoord[${unit}], texture[${unit}], ${target};`);
        }
        for (const unit of units) this.unit(unit, units);
        if (flags & COLOR_SUM) lines.push(`ADD_SAT color.xyz, ${this.previous}, fragment.color.secondary;`, `MOV color.w, ${this.previous}.w;`, "MOV result.color, color;");
        else lines.push(`MOV result.color, ${this.previous};`);
        return [
            "!!ARBfp1.0", ...(fog ? [`OPTION ARB_fog_${["linear", "exp", "exp2"][fog - 1]};`] : []),
            ...(targets.includes(TARGETS[SHADOW_TARGET - 1]) ? ["OPTION ARB_fragment_program_shadow;"] : []),
            `TEMP ${["color", "made", "first", "second", "third", ...units.map(unit => `texel${unit}`)].join(", ")};`, ...lines, "END",
        ].join("\n");
    }

    private word(unit: number, word: UnitWord): number { return this.key[FragmentWord.UNITS + unit * UNIT_WORDS + word]; }

    /** Gives `made` to the next unit; components that nobody wrote are those of the unit before. */
    private finish(mask: string): void {
        const rest = [..."xyzw"].filter(component => !mask.includes(component)).join("");
        if (rest) this.lines.push(`MOV made.${rest}, ${this.previous};`);
        this.lines.push("MOV color, made;");
        this.previous = "color";
    }

    private unit(unit: number, units: readonly number[]): void {
        const { lines, previous } = this, word = this.word(unit, UnitWord.TEXTURE), texel = `texel${unit}`, constant = `state.texenv[${unit}].color`;
        const mask = `${word & Texel.HAS_RGB ? "xyz" : ""}${word & Texel.HAS_ALPHA ? "w" : ""}`, both = `${previous}, ${texel}`;
        const environment: Environment = word >> ENVIRONMENT_SHIFT;
        switch (environment) {
            case Environment.REPLACE:
                lines.push(`MOV made.${mask}, ${texel};`);
                break;
            case Environment.MODULATE:
                lines.push(`MUL made.${mask}, ${both};`);
                break;
            case Environment.DECAL:
                lines.push(`LRP made.xyz, ${texel}.w, ${texel}, ${previous};`);
                this.finish("xyz");
                return;
            case Environment.BLEND:
                lines.push(`MUL made.${mask}, ${both};`);
                if (word & Texel.HAS_RGB) lines.push(`LRP made.${word & Texel.IS_INTENSITY ? "xyzw" : "xyz"}, ${texel}, ${constant}, ${previous};`);
                break;
            case Environment.ADD:
                lines.push(`MUL made.${mask}, ${both};`);
                if (word & Texel.HAS_RGB) lines.push(`ADD_SAT made.${word & Texel.IS_INTENSITY ? "xyzw" : "xyz"}, ${both};`);
                break;
            case Environment.COMBINE:
                // A unit that reads a texture which is not there does nothing.
                if (this.combines(unit, units)) this.finish("xyzw");
                return;
        }
        this.finish(mask);
    }

    // ---- GL_COMBINE

    private combines(unit: number, units: readonly number[]): boolean {
        const rgb = this.word(unit, UnitWord.COMBINE_RGB), alpha = this.word(unit, UnitWord.COMBINE_ALPHA), dotsAll = (rgb & 7) === Combine.DOT3_RGBA;
        for (const word of dotsAll ? [rgb] : [rgb, alpha]) for (const argument of argumentsOf(word)) {
            const source = argument & 15;
            if (source >= CombineSource.TEXTURE0 && !units.includes(source - CombineSource.TEXTURE0)) return false;
        }
        this.combine(unit, rgb, dotsAll ? "xyzw" : "xyz");
        if (!dotsAll) this.combine(unit, alpha, "w");
        return true;
    }

    private combine(unit: number, word: number, mask: "xyz" | "w" | "xyzw"): void {
        const { lines } = this, operation: Combine = word & 7, target = `made.${mask}`;
        const [a, b, c] = argumentsOf(word).map((argument, i) => this.argument(unit, argument, ["first", "second", "third"][i], mask));
        switch (operation) {
            case Combine.REPLACE: lines.push(`MOV ${target}, ${a};`); break;
            case Combine.MODULATE: lines.push(`MUL ${target}, ${a}, ${b};`); break;
            case Combine.ADD: lines.push(`ADD ${target}, ${a}, ${b};`); break;
            case Combine.ADD_SIGNED: lines.push(`ADD ${target}, ${a}, ${b};`, `SUB ${target}, made, {0.5}.x;`); break;
            case Combine.INTERPOLATE: lines.push(`LRP ${target}, ${c}, ${a}, ${b};`); break;
            case Combine.SUBTRACT: lines.push(`SUB ${target}, ${a}, ${b};`); break;
            case Combine.DOT3_RGB: case Combine.DOT3_RGBA:
                lines.push(`SUB first.xyz, ${a}, {0.5}.x;`, `SUB second.xyz, ${b}, {0.5}.x;`, `DP3 ${target}, first, second;`, `MUL ${target}, made, {4}.x;`);
                break;
        }
        lines.push(`MUL_SAT ${target}, made, {${1 << (word >> COMBINE_SCALE_SHIFT & 3)}}.x;`);
    }

    private argument(unit: number, argument: number, name: string, mask: string): string {
        const source = argument & 15;
        const register = source === CombineSource.TEXTURE ? `texel${unit}` : source === CombineSource.CONSTANT ? `state.texenv[${unit}].color`
            : source === CombineSource.PRIMARY_COLOR ? "fragment.color" : source === CombineSource.PREVIOUS ? this.previous : `texel${source - CombineSource.TEXTURE0}`;
        const value = argument & CombineOperand.ALPHA ? `${register}.w` : register;
        if (!(argument & CombineOperand.INVERTED)) return value;
        this.lines.push(`SUB ${name}.${mask}, {1}.x, ${value};`);
        return name;
    }
}

/** The arguments that the function of a word has. */
function argumentsOf(word: number): number[] {
    const operation: Combine = word & 7, count = operation === Combine.REPLACE ? 1 : operation === Combine.INTERPOLATE ? 3 : 2;
    return Array.from({ length: count }, (_, i) => word >> COMBINE_ARGUMENTS_SHIFT + i * COMBINE_ARGUMENT_BITS & (1 << COMBINE_ARGUMENT_BITS) - 1);
}

export const fixedFragmentText = (key: Int32Array): string => new FragmentText(key).text();
