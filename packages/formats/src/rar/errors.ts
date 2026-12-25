export class RarError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RarError';
    }
}
