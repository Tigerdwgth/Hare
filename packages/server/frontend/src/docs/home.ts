/** A home directory, or the root: no directory of a project. Too much in it to list its documents, most of it private. */
export const isHome = (path: string) => /^(\/(home|Users)\/[^/]+|\/root|)\/?$/.test(path);
