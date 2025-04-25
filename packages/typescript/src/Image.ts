import * as fs from 'fs'
import * as os from 'os'
import * as _path from 'path'
import { ObjectStorage } from './ObjectStorage'

type SupportedPythonSeries = '3.9' | '3.10' | '3.11' | '3.12' | '3.13'
const SUPPORTED_PYTHON_SERIES = ['3.9', '3.10', '3.11', '3.12', '3.13']
const LATEST_PYTHON_MICRO_VERSIONS = ['3.9.22', '3.10.17', '3.11.12', '3.12.10', '3.13.3']

export interface Context {
  sourcePath: string
  archivePath?: string
}

export class Image {
  private _dockerfile: string = ''
  private _contextList: Context[] = []

  get dockerfile(): string {
    return this._dockerfile
  }

  get contextList(): Context[] {
    return this._contextList
  }

  /**
   * Add commands to install packages using pip
   */
  pipInstall(
    packages: string | string[],
    options?: {
      findLinks?: string[]
      indexUrl?: string
      extraIndexUrls?: string[]
      pre?: boolean
      extraOptions?: string
    }
  ): Image {
    const pkgs = this.flattenStringArgs('pipInstall', 'packages', packages)
    if (!pkgs.length) return this

    const extraArgs = this.formatPipInstallArgs(options)
    this._dockerfile += `RUN python -m pip install ${pkgs.sort().map(this.shellEscape).join(' ')}${extraArgs}\n`

    return this
  }

  /**
   * Install dependencies from a requirements.txt file
   */
  pipInstallFromRequirements(
    requirementsTxt: string,
    options?: {
      findLinks?: string[]
      indexUrl?: string
      extraIndexUrls?: string[]
      pre?: boolean
      extraOptions?: string
    }
  ): Image {
    const expandedPath = Image.expandHomePath(requirementsTxt)
    if (!fs.existsSync(expandedPath)) {
      throw new Error(`Requirements file ${requirementsTxt} does not exist`)
    }

    const extraArgs = this.formatPipInstallArgs(options)

    const archivePath = ObjectStorage.computeArchiveBasePath(expandedPath)
    this._contextList.push({ sourcePath: expandedPath, archivePath })
    this._dockerfile += `COPY ${archivePath} /.requirements.txt\n`
    this._dockerfile += `RUN python -m pip install -r /.requirements.txt${extraArgs}\n`

    return this
  }

  /**
   * Add a local file to the image
   */
  addLocalFile(localPath: string, remotePath: string): Image {
    if (remotePath.endsWith('/')) {
      remotePath = remotePath + _path.basename(localPath)
    }

    const expandedPath = Image.expandHomePath(localPath)
    const archivePath = ObjectStorage.computeArchiveBasePath(expandedPath)
    this._contextList.push({ sourcePath: expandedPath, archivePath })
    this._dockerfile += `COPY ${archivePath} ${remotePath}\n`

    return this
  }

  /**
   * Add a local directory to the image
   */
  addLocalDir(localPath: string, remotePath: string): Image {
    const expandedPath = Image.expandHomePath(localPath)
    const archivePath = ObjectStorage.computeArchiveBasePath(expandedPath)

    this._contextList.push({ sourcePath: expandedPath, archivePath })
    this._dockerfile += `COPY ${archivePath} ${remotePath}\n`

    return this
  }

  /**
   * Run commands in the image
   */
  runCommands(...commands: (string | string[])[]): Image {
    const cmds = this.flattenStringArgs('runCommands', 'commands', commands)
    if (!cmds.length) return this

    for (const cmd of cmds) {
      this._dockerfile += `RUN ${cmd}\n`
    }

    return this
  }

  /**
   * Set environment variables in the image
   */
  env(vars: Record<string, string>): Image {
    const nonStringKeys = Object.entries(vars)
      .filter(([, value]) => typeof value !== 'string')
      .map(([key]) => key)

    if (nonStringKeys.length) {
      throw new Error(`Image ENV variables must be strings. Invalid keys: ${nonStringKeys}`)
    }

    for (const [key, val] of Object.entries(vars)) {
      this._dockerfile += `ENV ${key}=${this.shellEscape(val)}\n`
    }

    return this
  }

  /**
   * Set the working directory in the image
   */
  workdir(dirPath: string): Image {
    this._dockerfile += `WORKDIR ${this.shellEscape(dirPath)}\n`
    return this
  }

  /**
   * Set the entrypoint for the image
   */
  entrypoint(entrypointCommands: string[]): Image {
    if (!Array.isArray(entrypointCommands) || !entrypointCommands.every((x) => typeof x === 'string')) {
      throw new Error('entrypoint_commands must be a list of strings')
    }

    const argsStr = entrypointCommands.map((arg) => `"${arg}"`).join(', ')
    this._dockerfile += `ENTRYPOINT [${argsStr}]\n`

    return this
  }

  /**
   * Set the default command for the image
   */
  cmd(cmd: string[]): Image {
    if (!Array.isArray(cmd) || !cmd.every((x) => typeof x === 'string')) {
      throw new Error('Image CMD must be a list of strings')
    }

    const cmdStr = cmd.map((arg) => `"${arg}"`).join(', ')
    this._dockerfile += `CMD [${cmdStr}]\n`

    return this
  }

  /**
   * Add raw Dockerfile commands
   */
  dockerfileCommands(dockerfileCommands: (string | string[])[], contextDir?: string): Image {
    const cmds = this.flattenStringArgs('dockerfileCommands', 'dockerfileCommands', dockerfileCommands)
    if (!cmds.length) return this

    if (contextDir) {
      const expandedPath = Image.expandHomePath(contextDir)
      if (!fs.existsSync(expandedPath) || !fs.statSync(expandedPath).isDirectory()) {
        throw new Error(`Context directory ${contextDir} does not exist`)
      }
    }

    for (const [contextPath, originalPath] of Image.extractCopySources(cmds.join('\n'), contextDir || '')) {
      let archiveBasePath = contextPath
      if (contextDir && !originalPath.startsWith(contextDir)) {
        archiveBasePath = contextPath.substring(contextDir.length)
        // Remove leading separators
        archiveBasePath = archiveBasePath.replace(/^[\/\\]+/, '')
      }
      this._contextList.push({ sourcePath: contextPath, archivePath: archiveBasePath })
    }

    this._dockerfile += cmds.join('\n') + '\n'
    return this
  }

  /**
   * Create an Image from an existing Dockerfile
   */
  static fromDockerfile(path: string): Image {
    const expandedPath = _path.resolve(Image.expandHomePath(path))
    if (!fs.existsSync(expandedPath)) {
      throw new Error(`Dockerfile ${path} does not exist`)
    }

    const dockerfileContent = fs.readFileSync(expandedPath, 'utf-8')
    const img = new Image()
    img._dockerfile = dockerfileContent

    // Remove dockerfile filename from path to get the path prefix
    const pathPrefix = _path.dirname(expandedPath) + _path.sep

    for (const [contextPath, originalPath] of Image.extractCopySources(dockerfileContent, pathPrefix)) {
      let archiveBasePath = contextPath
      if (!originalPath.startsWith(pathPrefix)) {
        // Remove the path prefix from the context path to get the archive path
        archiveBasePath = contextPath.substring(pathPrefix.length)
        // Remove leading separators
        archiveBasePath = archiveBasePath.replace(/^[\/\\]+/, '')
      }
      img._contextList.push({ sourcePath: contextPath, archivePath: archiveBasePath })
    }

    return img
  }

  /**
   * Create a base image
   */
  static base(image: string): Image {
    const img = new Image()
    img._dockerfile = `FROM ${image}\n`
    return img
  }

  /**
   * Create a Debian slim image with Python
   */
  static debianSlim(pythonVersion?: SupportedPythonSeries): Image {
    const version = Image.processPythonVersion(pythonVersion)
    const img = new Image()

    const commands = [
      `FROM python:${version}-slim-bookworm`,
      'RUN apt-get update',
      'RUN apt-get install -y gcc gfortran build-essential',
      'RUN pip install --upgrade pip',
      // Set debian front-end to non-interactive to avoid users getting stuck with input prompts.
      // eslint-disable-next-line quotes
      "RUN echo 'debconf debconf/frontend select Noninteractive' | debconf-set-selections",
    ]

    img._dockerfile = commands.join('\n') + '\n'
    return img
  }

  private formatPipInstallArgs(options?: {
    findLinks?: string[]
    indexUrl?: string
    extraIndexUrls?: string[]
    pre?: boolean
    extraOptions?: string
  }): string {
    if (!options) return ''

    let extraArgs = ''

    if (options.findLinks) {
      for (const findLink of options.findLinks) {
        extraArgs += ` --find-links ${this.shellEscape(findLink)}`
      }
    }

    if (options.indexUrl) {
      extraArgs += ` --index-url ${this.shellEscape(options.indexUrl)}`
    }

    if (options.extraIndexUrls) {
      for (const extraIndexUrl of options.extraIndexUrls) {
        extraArgs += ` --extra-index-url ${this.shellEscape(extraIndexUrl)}`
      }
    }

    if (options.pre) {
      extraArgs += ' --pre'
    }

    if (options.extraOptions) {
      extraArgs += ` ${options.extraOptions.trim()}`
    }

    return extraArgs
  }

  private flattenStringArgs(functionName: string, argName: string, args: any): string[] {
    const result: string[] = []

    const flatten = (arg: any) => {
      if (typeof arg === 'string') {
        result.push(arg)
      } else if (Array.isArray(arg)) {
        for (const item of arg) {
          flatten(item)
        }
      } else {
        throw new Error(`${functionName}: ${argName} must only contain strings`)
      }
    }

    flatten(args)
    return result
  }

  private shellEscape(str: string): string {
    // eslint-disable-next-line quotes
    return `'${str.replace(/'/g, "'\\''")}'`
  }

  private static expandHomePath(filePath: string): string {
    return filePath.replace(/^~/, os.homedir())
  }

  private static processPythonVersion(pythonVersion?: SupportedPythonSeries): string {
    if (!pythonVersion) {
      // Default to latest
      return '3.12'
    }

    if (!SUPPORTED_PYTHON_SERIES.includes(pythonVersion)) {
      throw new Error(
        `Unsupported Python version: ${pythonVersion}. ` +
          `Daytona supports the following series: ${SUPPORTED_PYTHON_SERIES.join(', ')}`
      )
    }

    // Map series to latest micro version
    const seriesMap = Object.fromEntries(
      LATEST_PYTHON_MICRO_VERSIONS.map((v) => {
        const [major, minor, micro] = v.split('.')
        return [`${major}.${minor}`, micro]
      })
    )

    const micro = seriesMap[pythonVersion]
    return `${pythonVersion}.${micro}`
  }

  /**
   * Extract source files from COPY commands in a Dockerfile
   */
  private static extractCopySources(dockerfileContent: string, pathPrefix: string = ''): Array<[string, string]> {
    const sources: Array<[string, string]> = []
    const lines = dockerfileContent.split('\n')

    for (const line of lines) {
      // Skip empty lines and comments
      if (!line.trim() || line.trim().startsWith('#')) {
        continue
      }

      // Check if the line contains a COPY command
      if (/^\s*COPY\s/.test(line)) {
        const commandParts = this.parseCopyCommand(line)

        if (commandParts) {
          // Get source paths from the parsed command parts
          for (const source of commandParts.sources) {
            // Handle absolute and relative paths differently
            const fullPathPattern = _path.isAbsolute(source) ? source : _path.join(pathPrefix, source)

            try {
              // Handle glob patterns (simplified implementation)
              // This is a simplified approach compared to Python's glob
              if (fs.existsSync(fullPathPattern)) {
                sources.push([fullPathPattern, source])
              } else {
                // If no files match, include the pattern anyway
                sources.push([fullPathPattern, source])
              }
            } catch {
              // If there's an error (e.g., invalid path), include the pattern anyway
              sources.push([fullPathPattern, source])
            }
          }
        }
      }
    }

    return sources
  }

  /**
   * Parse a COPY command to extract sources and destination
   */
  private static parseCopyCommand(line: string): { sources: string[]; dest: string } | null {
    // Remove initial "COPY" and strip whitespace
    const parts = line.trim().substring(4).trim()

    // Handle JSON array format: COPY ["src1", "src2", "dest"]
    if (parts.startsWith('[')) {
      try {
        // Parse the JSON-like array format
        const jsonString = parts.replace(/\[|\]/g, '')
        // This is a simplified split that handles quotes
        const elements = this.splitQuoted(jsonString)

        if (elements.length < 2) {
          return null
        }

        return {
          sources: elements.slice(0, -1),
          dest: elements[elements.length - 1],
        }
      } catch {
        return null
      }
    }

    // Handle regular format with possible flags
    const splitParts = this.splitQuoted(parts)

    // Extract flags like --chown, --chmod, --from
    let sourcesStartIdx = 0
    for (let i = 0; i < splitParts.length; i++) {
      const part = splitParts[i]
      if (part.startsWith('--')) {
        // Skip the flag and its value if it has one
        if (!part.includes('=') && i + 1 < splitParts.length && !splitParts[i + 1].startsWith('--')) {
          sourcesStartIdx = i + 2
        } else {
          sourcesStartIdx = i + 1
        }
      } else {
        break
      }
    }

    // After skipping flags, we need at least one source and one destination
    if (splitParts.length - sourcesStartIdx < 2) {
      return null
    }

    return {
      sources: splitParts.slice(sourcesStartIdx, splitParts.length - 1),
      dest: splitParts[splitParts.length - 1],
    }
  }

  /**
   * Split a string by whitespace, respecting quotes
   */
  private static splitQuoted(str: string): string[] {
    const result: string[] = []
    let current = ''
    let inQuote: null | string = null
    let escaped = false

    for (let i = 0; i < str.length; i++) {
      const char = str[i]

      if (escaped) {
        current += char
        escaped = false
        continue
      }

      if (char === '\\') {
        escaped = true
        continue
      }

      if (inQuote) {
        if (char === inQuote) {
          inQuote = null
        } else {
          current += char
        }
        continue
      }

      if (char === '"' || char === "'") {
        inQuote = char
        continue
      }

      if (/\s/.test(char) && !inQuote) {
        if (current) {
          result.push(current)
          current = ''
        }
        continue
      }

      current += char
    }

    if (current) {
      result.push(current)
    }

    return result
  }
}
