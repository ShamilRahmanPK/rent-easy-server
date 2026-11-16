-- AlterTable
ALTER TABLE `Property` ADD COLUMN `associationDues` DECIMAL(12, 2) NULL,
    ADD COLUMN `buildingName` VARCHAR(191) NULL,
    ADD COLUMN `kind` ENUM('house', 'flat', 'building') NOT NULL DEFAULT 'building',
    ADD COLUMN `lotArea` DECIMAL(10, 2) NULL,
    ADD COLUMN `rentMode` ENUM('whole', 'by_room') NOT NULL DEFAULT 'whole';

-- AlterTable
ALTER TABLE `Unit` ADD COLUMN `commercialUse` ENUM('retail', 'office', 'warehouse', 'other') NULL,
    MODIFY `unitType` ENUM('studio', 'one_bedroom', 'two_bedroom', 'three_bedroom', 'house', 'room', 'bedspace', 'commercial') NOT NULL;

-- AlterTable
ALTER TABLE `FileAsset` ADD COLUMN `transferId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('property_photo', 'unit_photo', 'ownership_document', 'avatar', 'id_document', 'transfer_document') NOT NULL;

-- CreateTable
CREATE TABLE `OwnershipTransfer` (
    `id` VARCHAR(191) NOT NULL,
    `propertyId` VARCHAR(191) NOT NULL,
    `kind` ENUM('handover', 'claim') NOT NULL,
    `status` ENUM('AwaitingResponse', 'InReview', 'OnHold', 'Completed', 'Declined', 'Rejected', 'Cancelled') NOT NULL DEFAULT 'AwaitingResponse',
    `initiatedById` VARCHAR(191) NOT NULL,
    `fromOwnerId` VARCHAR(191) NOT NULL,
    `toUserId` VARCHAR(191) NOT NULL,
    `message` TEXT NULL,
    `acceptsTenancies` BOOLEAN NOT NULL DEFAULT false,
    `responseNote` TEXT NULL,
    `respondedAt` DATETIME(3) NULL,
    `responseDeadline` DATETIME(3) NULL,
    `reviewedById` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `decisionNote` TEXT NULL,
    `objectionNote` TEXT NULL,
    `effectiveAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `OwnershipTransfer_propertyId_status_idx`(`propertyId`, `status`),
    INDEX `OwnershipTransfer_status_effectiveAt_idx`(`status`, `effectiveAt`),
    INDEX `OwnershipTransfer_fromOwnerId_idx`(`fromOwnerId`),
    INDEX `OwnershipTransfer_toUserId_idx`(`toUserId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OwnershipHistory` (
    `id` VARCHAR(191) NOT NULL,
    `propertyId` VARCHAR(191) NOT NULL,
    `fromUserId` VARCHAR(191) NULL,
    `toUserId` VARCHAR(191) NOT NULL,
    `transferId` VARCHAR(191) NULL,
    `effectiveAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `OwnershipHistory_propertyId_effectiveAt_idx`(`propertyId`, `effectiveAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `FileAsset_transferId_idx` ON `FileAsset`(`transferId`);

-- AddForeignKey
ALTER TABLE `FileAsset` ADD CONSTRAINT `FileAsset_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `OwnershipTransfer`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipTransfer` ADD CONSTRAINT `OwnershipTransfer_propertyId_fkey` FOREIGN KEY (`propertyId`) REFERENCES `Property`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipTransfer` ADD CONSTRAINT `OwnershipTransfer_initiatedById_fkey` FOREIGN KEY (`initiatedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipTransfer` ADD CONSTRAINT `OwnershipTransfer_fromOwnerId_fkey` FOREIGN KEY (`fromOwnerId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipTransfer` ADD CONSTRAINT `OwnershipTransfer_toUserId_fkey` FOREIGN KEY (`toUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipTransfer` ADD CONSTRAINT `OwnershipTransfer_reviewedById_fkey` FOREIGN KEY (`reviewedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipHistory` ADD CONSTRAINT `OwnershipHistory_propertyId_fkey` FOREIGN KEY (`propertyId`) REFERENCES `Property`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipHistory` ADD CONSTRAINT `OwnershipHistory_fromUserId_fkey` FOREIGN KEY (`fromUserId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipHistory` ADD CONSTRAINT `OwnershipHistory_toUserId_fkey` FOREIGN KEY (`toUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OwnershipHistory` ADD CONSTRAINT `OwnershipHistory_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `OwnershipTransfer`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;


-- Existing properties get a kind from what they hold: a house or single-unit condo becomes a house or a flat, anything else a building.
UPDATE `Property` p SET p.`kind` = CASE
    WHEN p.`propertyType` IN ('house', 'townhouse') AND (SELECT COUNT(*) FROM `Unit` u WHERE u.`propertyId` = p.`id`) <= 1 THEN 'house'
    WHEN p.`propertyType` = 'condominium' AND (SELECT COUNT(*) FROM `Unit` u WHERE u.`propertyId` = p.`id`) <= 1 THEN 'flat'
    ELSE 'building'
END;

-- One open transfer per property. MySQL has no partial unique index, so a generated column is empty once the transfer is finished.
ALTER TABLE `OwnershipTransfer`
    ADD COLUMN `openPropertyId` VARCHAR(191) GENERATED ALWAYS AS (IF(`status` IN ('AwaitingResponse', 'InReview', 'OnHold'), `propertyId`, NULL)) VIRTUAL,
    ADD UNIQUE INDEX `OwnershipTransfer_one_open_per_property` (`openPropertyId`);
