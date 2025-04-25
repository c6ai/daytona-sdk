import { ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as tar from 'tar'

export interface ObjectStorageConfig {
  endpointUrl: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
  bucketName?: string
}

export class ObjectStorage {
  private bucketName: string
  private s3Client: S3Client

  constructor(config: ObjectStorageConfig) {
    this.bucketName = config.bucketName || 'daytona-volume-builds'
    this.s3Client = new S3Client({
      endpoint: config.endpointUrl,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        sessionToken: config.sessionToken,
      },
      forcePathStyle: true,
    })
  }

  /**
   * Upload a file or directory to object storage
   */
  async upload(
    path: string,
    organizationId: string,
    archiveBasePath?: string,
    deleteTar: boolean = true
  ): Promise<string> {
    if (!fs.existsSync(path)) {
      throw new Error(`Path does not exist: ${path}`)
    }

    // Compute hash for the path
    const pathHash = this.computeHashForPathMd5(path, archiveBasePath)

    // Define the S3 prefix
    const prefix = `${organizationId}/${pathHash}/`
    const s3Key = `${prefix}context.tar`

    // Check if it already exists in S3
    const exists = await this.folderExistsInS3(prefix)
    if (exists) {
      return pathHash
    }

    // Create tar archive
    const tarFile = await this.createTarUncompressed(path, archiveBasePath, 'context.tar')

    // Upload to S3
    const fileContent = fs.readFileSync(tarFile)
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: s3Key,
        Body: fileContent,
      })
    )

    // Delete tar file if requested
    if (deleteTar) {
      fs.unlinkSync(tarFile)
    }

    return pathHash
  }

  /**
   * Compute a hash for a file or directory
   */
  private computeHashForPathMd5(pathStr: string, archiveBasePath?: string): string {
    const md5Hasher = crypto.createHash('md5')
    const absPathStr = path.resolve(pathStr)

    if (!archiveBasePath) {
      archiveBasePath = ObjectStorage.computeArchiveBasePath(pathStr)
    }
    md5Hasher.update(archiveBasePath)

    if (fs.statSync(absPathStr).isFile()) {
      // For files, hash the content
      const fileContent = fs.readFileSync(absPathStr)
      md5Hasher.update(fileContent)
    } else {
      // For directories, recursively hash all files and their paths
      this.hashDirectory(absPathStr, pathStr, md5Hasher)
    }

    return md5Hasher.digest('hex')
  }

  /**
   * Recursively hash a directory and its contents
   */
  private hashDirectory(dirPath: string, basePath: string, hasher: crypto.Hash): void {
    const files = fs.readdirSync(dirPath)

    if (files.length === 0) {
      // Empty directory
      const relDir = path.relative(basePath, dirPath)
      hasher.update(relDir)
      return
    }

    for (const file of files) {
      const fullPath = path.join(dirPath, file)
      const stat = fs.statSync(fullPath)

      if (stat.isDirectory()) {
        this.hashDirectory(fullPath, basePath, hasher)
      } else {
        // Handle file
        const relPath = path.relative(basePath, fullPath)
        hasher.update(relPath)

        const fileContent = fs.readFileSync(fullPath)
        hasher.update(fileContent)
      }
    }
  }

  /**
   * Check if a prefix (folder) exists in S3
   */
  private async folderExistsInS3(prefix: string): Promise<boolean> {
    try {
      const response = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          MaxKeys: 1,
        })
      )

      return !!response.Contents && response.Contents.length > 0
    } catch (error) {
      console.error('Error checking if folder exists in S3:', error)
      return false
    }
  }

  /**
   * Create a tar archive of the specified path
   */
  private async createTarUncompressed(
    sourcePath: string,
    archiveBasePath?: string,
    tarPath: string = 'context.tar'
  ): Promise<string> {
    sourcePath = path.normalize(sourcePath)

    if (!archiveBasePath) {
      archiveBasePath = ObjectStorage.computeArchiveBasePath(sourcePath)
    }

    // Create temp directory for the tar file
    const tempDir = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), 'daytona-'))
    const tarFilePath = path.join(tempDir, tarPath)

    // Create the tar file
    await tar.create(
      {
        file: tarFilePath,
        cwd: path.dirname(sourcePath),
        portable: true,
        gzip: false,
      },
      [path.basename(sourcePath)]
    )

    return tarFilePath
  }

  /**
   * Compute the base path for an archive
   */
  static computeArchiveBasePath(pathStr: string): string {
    const normalizedPath = path.normalize(pathStr)
    const [drive, pathWithoutDrive] = ObjectStorage.splitDrive(normalizedPath)

    // Remove leading separators (both / and \)
    return pathWithoutDrive.replace(/^[\/\\]+/, '')
  }

  /**
   * Split a path into drive letter and path components (for Windows compatibility)
   */
  private static splitDrive(pathStr: string): [string, string] {
    const match = pathStr.match(/^([a-zA-Z]:)([\\/].*)?$/)
    if (match) {
      return [match[1], match[2] || '']
    }
    return ['', pathStr]
  }
}
