


export class NotFoundError extends Error {
    constructor(message) {
        super(message);
        this.name = "NotFoundError";
        this.statusCode = 404;
    }
}


export class InvalidError extends Error {
    constructor(message){
        super(message);
        this.name = "InvalidError";
        this.statusCode = 422
    }
}


export class UnauthorizedError extends Error {
    constructor(message){
        super(message);
        this.name = "UnauthorizedError";
        this.statusCode = 401
    }
}

export class ForbiddenError extends Error {
    constructor(message){
        super(message);
        this.name = "ForbiddenError";
        this.statusCode = 403
    }
}

export class ServiceUnavailableError extends Error {
    constructor(message){
        super(message);
        this.name = "ServiceUnavailableError";
        this.statusCode = 503
    }
}


export class NotImplementedError extends Error {
    constructor(message){
        super(message);
        this.name = "NotImplementedError";
        this.statusCode = 501
    }
}